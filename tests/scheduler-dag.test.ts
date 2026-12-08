import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Library } from '../apps/server/storage.js'
import { WorkflowScheduler } from '../apps/server/scheduler.js'
import { runParallelFailFast } from '../apps/server/util.js'

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms))

test('V2 调度器：DAG 拓扑并行、章节写锁互斥、跨章并发不阻塞与前章归档依赖等待', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xuande-dag-'))
  const lib = new Library(dir)
  const scheduler = new WorkflowScheduler()
  t.after(async () => {
    await scheduler.close()
    lib.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const { id: bid } = lib.create('调度测试书')
  const book = lib.get(bid)
  const ch1 = book.add('第一章', '第一卷')
  const ch2 = book.add('第二章', '第一卷')

  // 1. DAG topological parallelism: B and C both depend on A, D depends on B and C.
  const timeline: string[] = []
  let peakParallel = 0
  let curParallel = 0

  const { graphId, done } = scheduler.startGraph(book, {
    kind: 'test_dag',
    chapter: ch1.id,
    nodes: [
      {
        nodeKey: 'A',
        role: 'chief',
        label: '节点A',
        run: async () => {
          timeline.push('A:start')
          await delay(20)
          timeline.push('A:end')
          return { v: 1 }
        },
      },
      {
        nodeKey: 'B',
        role: 'continuity',
        label: '节点B',
        dependsOn: ['A'],
        run: async (ctx) => {
          assert.equal(ctx.results.get('A')?.v, 1)
          curParallel++
          peakParallel = Math.max(peakParallel, curParallel)
          await delay(50)
          curParallel--
          return { b: 2 }
        },
      },
      {
        nodeKey: 'C',
        role: 'editor',
        label: '节点C',
        dependsOn: ['A'],
        run: async (ctx) => {
          assert.equal(ctx.results.get('A')?.v, 1)
          curParallel++
          peakParallel = Math.max(peakParallel, curParallel)
          await delay(50)
          curParallel--
          return { c: 3 }
        },
      },
      {
        nodeKey: 'D',
        role: 'chief',
        label: '节点D',
        dependsOn: ['B', 'C'],
        run: async (ctx) => {
          assert.equal(ctx.results.get('B')?.b, 2)
          assert.equal(ctx.results.get('C')?.c, 3)
          return { sum: 6 }
        },
      },
    ],
    onComplete: (results) => ({ sum: results.get('D')?.sum }),
  })
  await done
  const g = scheduler.getGraph(book, graphId)
  assert.equal(g.status, 'done')
  assert.equal(peakParallel, 2, 'B 和 C 应当并行执行')
  assert.equal(g.summary.sum, 6)

  // 2. Same-chapter write lock mutual exclusion vs cross-chapter concurrency
  const lockEvents: string[] = []
  const g1 = scheduler.startGraph(book, {
    kind: 'write_1',
    chapter: ch1.id,
    chapterWriteLock: ch1.id,
    nodes: [
      {
        nodeKey: 'w1',
        role: 'writer',
        label: '写章1-A',
        run: async () => {
          lockEvents.push('ch1-A:start')
          await delay(60)
          lockEvents.push('ch1-A:end')
        },
      },
    ],
  })
  const g2 = scheduler.startGraph(book, {
    kind: 'write_2',
    chapter: ch1.id,
    chapterWriteLock: ch1.id,
    nodes: [
      {
        nodeKey: 'w2',
        role: 'writer',
        label: '写章1-B',
        run: async () => {
          lockEvents.push('ch1-B:start')
          await delay(20)
          lockEvents.push('ch1-B:end')
        },
      },
    ],
  })
  let ch2StartedWhileCh1Running = false
  const g3 = scheduler.startGraph(book, {
    kind: 'write_ch2',
    chapter: ch2.id,
    chapterWriteLock: ch2.id,
    nodes: [
      {
        nodeKey: 'w3',
        role: 'writer',
        label: '写章2',
        run: async () => {
          if (lockEvents.includes('ch1-A:start') && !lockEvents.includes('ch1-A:end')) {
            ch2StartedWhileCh1Running = true
          }
          await delay(20)
        },
      },
    ],
  })
  await Promise.all([g1.done, g2.done, g3.done])
  assert.equal(
    lockEvents.indexOf('ch1-A:end') < lockEvents.indexOf('ch1-B:start'),
    true,
    '同章写锁必须互斥串行',
  )
  assert.equal(ch2StartedWhileCh1Running, true, '跨章写任务应当并发不互相阻塞')

  // 3. Archive dependency wait: ch2 waits for ch1 in-flight archive
  book.finalize(ch1.id, '第一章已定稿正文。', '')
  let archiveFinished = false
  scheduler.registerArchive(
    book.bookId,
    ch1.id,
    (async () => {
      await delay(60)
      archiveFinished = true
    })(),
  )
  let waitedTitles: string[] = []
  const waited = await scheduler.waitForEarlierArchives(book, ch2.id, undefined, (titles) => {
    waitedTitles = titles
  })
  assert.equal(archiveFinished, true)
  assert.deepEqual(waited, ['第一章'])
  assert.deepEqual(waitedTitles, ['第一章'])

  // 4. Node liveState telemetry propagation & cleanup on finish
  let observedLiveState: any = null
  const gLive = scheduler.startGraph(book, {
    kind: 'live_probe',
    chapter: ch1.id,
    nodes: [
      {
        nodeKey: 'sub_writer',
        role: 'writer',
        label: '执笔子Agent',
        run: async (ctx) => {
          ctx.setActivity('正在起草第 1 场…')
          ctx.setLiveState({ phase: 'thinking', model: 'demo-model', thinkingChars: 320 })
          observedLiveState = scheduler.getGraph(book, ctx.graphId).nodes[0].liveState
          await delay(10)
          return { ok: true }
        },
      },
    ],
  })
  await gLive.done
  assert.equal(observedLiveState?.phase, 'thinking')
  assert.equal(observedLiveState?.model, 'demo-model')
  assert.equal(observedLiveState?.thinkingChars, 320)
  const finishedGraph = scheduler.getGraph(book, gLive.graphId)
  assert.equal(finishedGraph.nodes[0].liveState, undefined, '节点完成后应清理运行期 liveState')
  assert.ok(
    finishedGraph.nodes[0].startedAt && finishedGraph.nodes[0].finishedAt,
    '节点应记录 startedAt 与 finishedAt 供展示运行耗时',
  )
})

test('V2 调度器：网关并发 Semaphore 限流、单节点失败重试与取消恢复', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xuande-dag-sem-'))
  const lib = new Library(dir)
  const scheduler = new WorkflowScheduler()
  t.after(async () => {
    await scheduler.close()
    lib.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const { id: bid } = lib.create('限流与重试')
  const book = lib.get(bid)

  // 1. Gateway semaphore enforces maxConcurrency = 2 across 5 parallel tasks
  let active = 0
  let maxActive = 0
  await Promise.all(
    Array.from({ length: 5 }, (_, i) =>
      scheduler.gatewayPool.run('gw-1', 2, async () => {
        active++
        maxActive = Math.max(maxActive, active)
        await delay(30)
        active--
        return i
      }),
    ),
  )
  assert.equal(maxActive, 2, '网关并发池上限应严格限制为 2')

  // 2. Single node failure + retry preserves already-done upstream node!
  let nodeACalls = 0
  let shouldFailB = true
  const makeSpec = () => ({
    kind: 'retry_test',
    nodes: [
      {
        nodeKey: 'A',
        role: 'chief',
        label: 'A',
        run: async () => {
          nodeACalls++
          return { token: 'ok-A' }
        },
      },
      {
        nodeKey: 'B',
        role: 'writer',
        label: 'B',
        dependsOn: ['A'],
        run: async (ctx: import('../apps/server/scheduler.js').NodeContext) => {
          if (shouldFailB) throw new Error('模拟上游超时')
          return { combined: String(ctx.results.get('A')?.token) + '+B' }
        },
      },
    ],
    onComplete: (results: ReadonlyMap<string, Record<string, unknown>>) => ({
      out: results.get('B')?.combined,
    }),
  })

  const first = scheduler.startGraph(book, makeSpec())
  await first.done
  const failedGraph = scheduler.getGraph(book, first.graphId)
  assert.equal(failedGraph.status, 'failed')
  assert.equal(nodeACalls, 1)

  shouldFailB = false
  const retried = scheduler.retryGraph(book, first.graphId, makeSpec())
  await retried.done
  const doneGraph = scheduler.getGraph(book, first.graphId)
  assert.equal(doneGraph.status, 'done')
  assert.equal(nodeACalls, 1, '已完成的节点 A 重试时不应重复执行')
  assert.equal(doneGraph.summary.out, 'ok-A+B')

  // 3. Cancel running graph cleanly
  const slow = scheduler.startGraph(book, {
    kind: 'cancel_test',
    nodes: [
      {
        nodeKey: 'slow',
        role: 'writer',
        label: '慢节点',
        run: async (ctx) => {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, 5000)
            ctx.signal.addEventListener('abort', () => {
              clearTimeout(timer)
              reject(ctx.signal.reason)
            })
          })
        },
      },
    ],
  })
  await delay(30)
  assert.equal(scheduler.cancelGraph(slow.graphId), true)
  await slow.done
  assert.equal(scheduler.getGraph(book, slow.graphId).status, 'cancelled')
})

test('V2 调度器：并行多节点任一失败立即中止其余节点、释放网关槽位且支持重试恢复', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xuande-dag-failfast-'))
  const lib = new Library(dir)
  const scheduler = new WorkflowScheduler()
  t.after(async () => {
    await scheduler.close()
    lib.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const { id: bid } = lib.create('失败联动中止测试')
  const book = lib.get(bid)

  let upstreamCalls = 0
  let shouldFailA = true
  let slowAborted = false
  let queuedBodyRan = false
  let downstreamRan = false

  const makeSpec = () => ({
    kind: 'failfast_dag',
    nodes: [
      {
        nodeKey: 'upstream',
        role: 'chief',
        label: '前置节点',
        run: async () => {
          upstreamCalls++
          return { seed: 'ok' }
        },
      },
      {
        nodeKey: 'branch_a',
        role: 'continuity',
        label: '分支A（失败源）',
        dependsOn: ['upstream'],
        run: async (ctx: import('../apps/server/scheduler.js').NodeContext) => {
          return await ctx.withGatewaySlot('gw-ff', 2, async () => {
            await delay(25)
            if (shouldFailA) throw new Error('模拟分支A上游 500 故障')
            return { a: 1 }
          })
        },
      },
      {
        nodeKey: 'branch_b',
        role: 'editor',
        label: '分支B（运行中）',
        dependsOn: ['upstream'],
        run: async (ctx: import('../apps/server/scheduler.js').NodeContext) => {
          return await ctx.withGatewaySlot('gw-ff', 2, async () => {
            if (!shouldFailA) return { b: 2 }
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(resolve, 5000)
              ctx.signal.addEventListener(
                'abort',
                () => {
                  clearTimeout(timer)
                  slowAborted = true
                  reject(ctx.signal.reason)
                },
                { once: true },
              )
            })
            return { b: 2 }
          })
        },
      },
      {
        nodeKey: 'branch_c',
        role: 'writer',
        label: '分支C（排队等槽位）',
        dependsOn: ['upstream'],
        run: async (ctx: import('../apps/server/scheduler.js').NodeContext) => {
          // Slight delay so branch_a and branch_b acquire the 2 slots first and branch_c queues in semaphore
          await delay(5)
          return await ctx.withGatewaySlot('gw-ff', 2, async () => {
            if (shouldFailA) queuedBodyRan = true
            return { c: 3 }
          })
        },
      },
      {
        nodeKey: 'merge',
        role: 'chief',
        label: '汇总节点',
        dependsOn: ['branch_a', 'branch_b', 'branch_c'],
        run: async (ctx: import('../apps/server/scheduler.js').NodeContext) => {
          downstreamRan = true
          return {
            sum:
              Number(ctx.results.get('branch_a')?.a ?? 0) +
              Number(ctx.results.get('branch_b')?.b ?? 0) +
              Number(ctx.results.get('branch_c')?.c ?? 0),
          }
        },
      },
    ],
    onComplete: (results: ReadonlyMap<string, Record<string, unknown>>) => ({
      sum: results.get('merge')?.sum,
    }),
  })

  const startedAt = Date.now()
  const run1 = scheduler.startGraph(book, makeSpec())
  // An unrelated task waiting on the same gateway should promptly take over the freed slot once run1 aborts
  const unrelatedTask = (async () => {
    await delay(10)
    return await scheduler.gatewayPool.run('gw-ff', 2, async () => 'other-task-ok')
  })()
  await run1.done
  assert.equal(await unrelatedTask, 'other-task-ok', '同网关的其他无关任务应当在槽位释放后正常执行完成')
  const elapsed = Date.now() - startedAt

  assert.ok(elapsed < 1500, `期望失败后立即中止其余节点而非等待 5s，实际耗时 ${elapsed}ms`)
  assert.equal(slowAborted, true, '运行中的同级节点 B 应当收到中止信号并退出')
  assert.equal(queuedBodyRan, false, '排队等待网关槽位的同级节点 C 应当直接退出队列，不得继续执行')
  assert.equal(downstreamRan, false, '下游汇总节点不应执行')
  assert.equal(scheduler.gatewayPool.activeCount('gw-ff'), 0, '失败中止后网关槽位必须立即完全释放')
  assert.equal(scheduler.gatewayPool.snapshot().length, 0, '失败中止后不应残留排队中的网关等待者')

  const g1 = scheduler.getGraph(book, run1.graphId)
  assert.equal(g1.status, 'failed', '节点失败引发的联动中止仍应将整图标记为 failed 而非 cancelled')
  assert.equal(g1.summary.error, '模拟分支A上游 500 故障')
  assert.equal(g1.summary.failedNodeKey, 'branch_a')
  const nodeB = g1.nodes.find((n) => n.nodeKey === 'branch_b')
  const nodeC = g1.nodes.find((n) => n.nodeKey === 'branch_c')
  const nodeMerge = g1.nodes.find((n) => n.nodeKey === 'merge')
  assert.equal(nodeB?.status, 'failed')
  assert.equal(nodeB?.result.abortedBySiblingFailure, true)
  assert.equal(nodeC?.status, 'failed')
  assert.equal(nodeC?.result.abortedBySiblingFailure, true)
  assert.equal(nodeMerge?.status, 'pending')

  // Retry after fixing branch_a: preserves done upstream, re-runs branch_a/b/c and merge
  shouldFailA = false
  const run2 = scheduler.retryGraph(book, run1.graphId, makeSpec())
  await run2.done
  const g2 = scheduler.getGraph(book, run1.graphId)
  assert.equal(g2.status, 'done')
  assert.equal(upstreamCalls, 1, '已完成的前置节点重试时不应重复执行')
  assert.equal(downstreamRan, true)
  assert.equal(g2.summary.sum, 6)
})

test('runParallelFailFast：单节点内多子 Agent 并发任一失败即中止其余子任务并释放网关槽位', async (t) => {
  const scheduler = new WorkflowScheduler()
  t.after(async () => {
    await scheduler.close()
  })

  let siblingAborted = false
  let queuedRan = false
  const startedAt = Date.now()

  await assert.rejects(
    () =>
      runParallelFailFast(undefined, [
        async (signal) =>
          scheduler.gatewayPool.run(
            'gw-sub',
            2,
            async () => {
              await delay(25)
              throw new Error('子任务 1 失败')
            },
            signal,
          ),
        async (signal) =>
          scheduler.gatewayPool.run(
            'gw-sub',
            2,
            async () => {
              await new Promise<void>((resolve, reject) => {
                const timer = setTimeout(resolve, 5000)
                signal.addEventListener(
                  'abort',
                  () => {
                    clearTimeout(timer)
                    siblingAborted = true
                    reject(signal.reason)
                  },
                  { once: true },
                )
              })
            },
            signal,
          ),
        async (signal) => {
          await delay(5)
          return scheduler.gatewayPool.run(
            'gw-sub',
            2,
            async () => {
              queuedRan = true
            },
            signal,
          )
        },
      ]),
    /子任务 1 失败/,
  )

  const elapsed = Date.now() - startedAt
  assert.ok(elapsed < 1500, `期望快速中止，实际耗时 ${elapsed}ms`)
  assert.equal(siblingAborted, true, '运行中的同级子 Agent 应收到中止信号')
  assert.equal(queuedRan, false, '排队等待槽位的子 Agent 不应继续执行')
  assert.equal(scheduler.gatewayPool.activeCount('gw-sub'), 0, '退出时所有网关槽位应已释放')
  assert.equal(scheduler.gatewayPool.snapshot().length, 0, '退出时不应残留等待队列')
})
