import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildApp } from '../apps/server/app.js'

test('跨设备当前章节同步：写操作更新、GET 不覆盖、锁定作品可读同步、删章清理', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'xuande-active-chapter-'))
  const { app } = await buildApp(root, 'active-chapter-pass')
  t.after(async () => {
    await app.close()
    rmSync(root, { recursive: true, force: true })
  })

  const login = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { password: 'active-chapter-pass' },
  })
  const cookie = login.headers['set-cookie']!.toString().split(';')[0]
  async function req(path: string, method: any = 'GET', payload?: any, expected = 200) {
    const r = await app.inject({ method, url: '/api' + path, headers: { cookie }, payload })
    assert.equal(r.statusCode, expected, `${method} ${path} -> ${r.statusCode}: ${r.body}`)
    return r.json()
  }

  const { id: bid } = await req('/books', 'POST', { title: '跨端测试' })
  const ch100 = await req(`/books/${bid}/chapters`, 'POST', { title: '第100章', volume: '第一卷' })
  let bookData = await req(`/books/${bid}`)
  assert.equal(bookData.meta.lastChapterId, ch100.id)
  assert.ok(bookData.meta.lastChapterAt > 0)

  const ch105 = await req(`/books/${bid}/chapters`, 'POST', { title: '第105章', volume: '第一卷' })
  bookData = await req(`/books/${bid}`)
  assert.equal(bookData.meta.lastChapterId, ch105.id)

  // Reading an older chapter via GET must NOT overwrite server lastChapterId (prevents stale prefetch clobbering)
  await req(`/books/${bid}/chapters/${ch100.id}`)
  bookData = await req(`/books/${bid}`)
  assert.equal(bookData.meta.lastChapterId, ch105.id)

  // Editing draft on ch100 moves active chapter to ch100
  const d100 = await req(`/books/${bid}/chapters/${ch100.id}`)
  await req(`/books/${bid}/chapters/${ch100.id}/draft`, 'PUT', {
    text: '桌面端编辑第100章。',
    base: d100.revision,
    version: d100.draft.version,
  })
  bookData = await req(`/books/${bid}`)
  assert.equal(bookData.meta.lastChapterId, ch100.id)

  // Explicit active-chapter sync moves to ch105 and is reflected in both /books and /books/:bid
  const synced = await req(`/books/${bid}/active-chapter`, 'PUT', { chapterId: ch105.id })
  assert.equal(synced.lastChapterId, ch105.id)
  assert.ok(synced.lastChapterAt >= bookData.meta.lastChapterAt)

  const list = await req('/books')
  const summary = list.find((b: any) => b.id === bid)
  assert.equal(summary.lastChapterId, ch105.id)
  assert.equal(summary.lastChapterAt, synced.lastChapterAt)

  // Locked book still allows syncing reading progress via /active-chapter
  await req(`/books/${bid}/lock`, 'PUT', { locked: true })
  const lockedSync = await req(`/books/${bid}/active-chapter`, 'PUT', { chapterId: ch100.id })
  assert.equal(lockedSync.lastChapterId, ch100.id)
  await req(`/books/${bid}/lock`, 'PUT', { locked: false })

  // Deleting the active chapter clears lastChapterId
  await req(`/books/${bid}/chapters/${ch100.id}`, 'DELETE')
  bookData = await req(`/books/${bid}`)
  assert.equal(bookData.meta.lastChapterId, '')
})
