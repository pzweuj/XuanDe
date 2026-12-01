<script setup lang="ts">
import { computed, ref } from 'vue'

type FileKey = 'setup.py' | 'pyproject.toml' | 'build_ext.py'

interface Token {
  t: string
  c?: 'kw' | 'ctrl' | 'fn' | 'ty' | 'str' | 'num' | 'cm' | 'var' | 'op' | 'dec'
}

const activeFile = ref<FileKey>('setup.py')

const files: Record<FileKey, { crumb: string[]; lang: string; line: number; col: number; lines: Token[][] }> = {
  'setup.py': {
    crumb: ['packaging-tools', 'setup.py', 'BuildExtensions'],
    lang: 'Python',
    line: 42,
    col: 24,
    lines: [
      [{ t: '#!/usr/bin/env python3', c: 'cm' }],
      [{ t: '"""Build configuration and native extension entry points."""', c: 'str' }],
      [],
      [{ t: 'from', c: 'ctrl' }, { t: ' pathlib ' }, { t: 'import', c: 'ctrl' }, { t: ' Path', c: 'ty' }],
      [{ t: 'import', c: 'ctrl' }, { t: ' os' }],
      [{ t: 'import', c: 'ctrl' }, { t: ' sys' }],
      [{ t: 'from', c: 'ctrl' }, { t: ' setuptools ' }, { t: 'import', c: 'ctrl' }, { t: ' Extension', c: 'ty' }, { t: ', ' }, { t: 'find_packages', c: 'fn' }, { t: ', ' }, { t: 'setup', c: 'fn' }],
      [{ t: 'from', c: 'ctrl' }, { t: ' setuptools.command.build_ext ' }, { t: 'import', c: 'ctrl' }, { t: ' build_ext', c: 'ty' }],
      [],
      [{ t: 'ROOT', c: 'var' }, { t: ' = ', c: 'op' }, { t: 'Path', c: 'ty' }, { t: '(__file__).resolve().parent' }],
      [{ t: 'README', c: 'var' }, { t: ' = (', c: 'op' }, { t: 'ROOT', c: 'var' }, { t: ' / ' }, { t: '"README.md"', c: 'str' }, { t: ').read_text(encoding=' }, { t: '"utf-8"', c: 'str' }, { t: ')' }],
      [{ t: 'MIN_PYTHON', c: 'var' }, { t: ' = (', c: 'op' }, { t: '3', c: 'num' }, { t: ', ' }, { t: '10', c: 'num' }, { t: ')' }],
      [],
      [{ t: 'if', c: 'ctrl' }, { t: ' sys.version_info < ' }, { t: 'MIN_PYTHON', c: 'var' }, { t: ':' }],
      [{ t: '    raise', c: 'ctrl' }, { t: ' RuntimeError', c: 'ty' }, { t: '(' }, { t: '"Python 3.10+ is required to build this package."', c: 'str' }, { t: ')' }],
      [],
      [],
      [{ t: 'def', c: 'kw' }, { t: ' ' }, { t: 'read_version', c: 'fn' }, { t: '() -> ' }, { t: 'str', c: 'ty' }, { t: ':' }],
      [{ t: '    ' }, { t: '"""Parse package version without importing runtime modules."""', c: 'str' }],
      [{ t: '    target', c: 'var' }, { t: ' = ' }, { t: 'ROOT', c: 'var' }, { t: ' / ' }, { t: '"src"', c: 'str' }, { t: ' / ' }, { t: '"pkgtools"', c: 'str' }, { t: ' / ' }, { t: '"__init__.py"', c: 'str' }],
      [{ t: '    for', c: 'ctrl' }, { t: ' raw ' }, { t: 'in', c: 'ctrl' }, { t: ' target.read_text(encoding=' }, { t: '"utf-8"', c: 'str' }, { t: ').splitlines():' }],
      [{ t: '        if', c: 'ctrl' }, { t: ' raw.startswith(' }, { t: '"__version__"', c: 'str' }, { t: '):' }],
      [{ t: '            return', c: 'ctrl' }, { t: ' raw.split(' }, { t: '"="', c: 'str' }, { t: ', ' }, { t: '1', c: 'num' }, { t: ')[', c: 'op' }, { t: '1', c: 'num' }, { t: '].strip().strip(' }, { t: '"\'\\""', c: 'str' }, { t: ')' }],
      [{ t: '    return', c: 'ctrl' }, { t: ' ' }, { t: '"0.0.0.dev0"', c: 'str' }],
      [],
      [],
      [{ t: 'class', c: 'kw' }, { t: ' ' }, { t: 'BuildExtensions', c: 'ty' }, { t: '(' }, { t: 'build_ext', c: 'ty' }, { t: '):' }],
      [{ t: '    ' }, { t: '"""Configure compiler flags per platform and enable LTO on release builds."""', c: 'str' }],
      [],
      [{ t: '    EXTRA_ARGS', c: 'var' }, { t: ' = {' }],
      [{ t: '        ' }, { t: '"msvc"', c: 'str' }, { t: ': [' }, { t: '"/O2"', c: 'str' }, { t: ', ' }, { t: '"/std:c++17"', c: 'str' }, { t: ', ' }, { t: '"/W3"', c: 'str' }, { t: '],' }],
      [{ t: '        ' }, { t: '"unix"', c: 'str' }, { t: ': [' }, { t: '"-O3"', c: 'str' }, { t: ', ' }, { t: '"-std=c++17"', c: 'str' }, { t: ', ' }, { t: '"-Wall"', c: 'str' }, { t: ', ' }, { t: '"-fvisibility=hidden"', c: 'str' }, { t: '],' }],
      [{ t: '    }' }],
      [],
      [{ t: '    def', c: 'kw' }, { t: ' ' }, { t: 'build_extensions', c: 'fn' }, { t: '(' }, { t: 'self', c: 'var' }, { t: ') -> ' }, { t: 'None', c: 'kw' }, { t: ':' }],
      [{ t: '        ctype', c: 'var' }, { t: ' = ' }, { t: 'self', c: 'var' }, { t: '.compiler.compiler_type' }],
      [{ t: '        flags', c: 'var' }, { t: ' = ' }, { t: 'list', c: 'ty' }, { t: '(' }, { t: 'self', c: 'var' }, { t: '.EXTRA_ARGS.get(ctype, []))' }],
      [{ t: '        if', c: 'ctrl' }, { t: ' os.environ.get(' }, { t: '"PKG_ENABLE_LTO"', c: 'str' }, { t: ') == ' }, { t: '"1"', c: 'str' }, { t: ' ' }, { t: 'and', c: 'kw' }, { t: ' ctype == ' }, { t: '"unix"', c: 'str' }, { t: ':' }],
      [{ t: '            flags.append(' }, { t: '"-flto"', c: 'str' }, { t: ')' }],
      [{ t: '        for', c: 'ctrl' }, { t: ' ext ' }, { t: 'in', c: 'ctrl' }, { t: ' ' }, { t: 'self', c: 'var' }, { t: '.extensions:' }],
      [{ t: '            ext.extra_compile_args = [*ext.extra_compile_args, *flags]' }],
      [{ t: '        ' }, { t: 'super', c: 'fn' }, { t: '().build_extensions()' }],
      [],
      [],
      [{ t: 'ext_modules', c: 'var' }, { t: ' = [' }],
      [{ t: '    ' }, { t: 'Extension', c: 'ty' }, { t: '(' }],
      [{ t: '        name=' }, { t: '"pkgtools._fast_index"', c: 'str' }, { t: ',' }],
      [{ t: '        sources=[' }, { t: '"src/pkgtools/native/index.cpp"', c: 'str' }, { t: '],' }],
      [{ t: '        include_dirs=[' }, { t: '"src/pkgtools/native/include"', c: 'str' }, { t: '],' }],
      [{ t: '        optional=' }, { t: 'True', c: 'kw' }, { t: ',' }],
      [{ t: '    )' }],
      [{ t: ']' }],
      [],
      [{ t: 'setup', c: 'fn' }, { t: '(' }],
      [{ t: '    name=' }, { t: '"packaging-tools"', c: 'str' }, { t: ',' }],
      [{ t: '    version=' }, { t: 'read_version', c: 'fn' }, { t: '(),' }],
      [{ t: '    description=' }, { t: '"Incremental index and schema packaging utilities"', c: 'str' }, { t: ',' }],
      [{ t: '    long_description=' }, { t: 'README', c: 'var' }, { t: ',' }],
      [{ t: '    long_description_content_type=' }, { t: '"text/markdown"', c: 'str' }, { t: ',' }],
      [{ t: '    package_dir={' }, { t: '""', c: 'str' }, { t: ': ' }, { t: '"src"', c: 'str' }, { t: '},' }],
      [{ t: '    packages=' }, { t: 'find_packages', c: 'fn' }, { t: '(where=' }, { t: '"src"', c: 'str' }, { t: '),' }],
      [{ t: '    python_requires=' }, { t: '">=3.10"', c: 'str' }, { t: ',' }],
      [{ t: '    ext_modules=' }, { t: 'ext_modules', c: 'var' }, { t: ',' }],
      [{ t: '    cmdclass={' }, { t: '"build_ext"', c: 'str' }, { t: ': ' }, { t: 'BuildExtensions', c: 'ty' }, { t: '},' }],
      [{ t: '    install_requires=[' }, { t: '"pydantic>=2.8"', c: 'str' }, { t: ', ' }, { t: '"tomli>=2.0; python_version<\'3.11\'"', c: 'str' }, { t: '],' }],
      [{ t: ')' }],
    ],
  },
  'pyproject.toml': {
    crumb: ['packaging-tools', 'pyproject.toml'],
    lang: 'TOML',
    line: 12,
    col: 18,
    lines: [
      [{ t: '[build-system]', c: 'kw' }],
      [{ t: 'requires', c: 'var' }, { t: ' = [' }, { t: '"setuptools>=69.0"', c: 'str' }, { t: ', ' }, { t: '"wheel"', c: 'str' }, { t: ']' }],
      [{ t: 'build-backend', c: 'var' }, { t: ' = ' }, { t: '"setuptools.build_meta"', c: 'str' }],
      [],
      [{ t: '[tool.pytest.ini_options]', c: 'kw' }],
      [{ t: 'minversion', c: 'var' }, { t: ' = ' }, { t: '"8.0"', c: 'str' }],
      [{ t: 'addopts', c: 'var' }, { t: ' = ' }, { t: '"-ra -q --strict-markers"', c: 'str' }],
      [{ t: 'testpaths', c: 'var' }, { t: ' = [' }, { t: '"tests"', c: 'str' }, { t: ']' }],
      [],
      [{ t: '[tool.ruff]', c: 'kw' }],
      [{ t: 'line-length', c: 'var' }, { t: ' = ' }, { t: '100', c: 'num' }],
      [{ t: 'target-version', c: 'var' }, { t: ' = ' }, { t: '"py312"', c: 'str' }],
    ],
  },
  'build_ext.py': {
    crumb: ['packaging-tools', 'src', 'pkgtools', 'build_ext.py'],
    lang: 'Python',
    line: 19,
    col: 12,
    lines: [
      [{ t: '"""Helper probes for compiler capability detection."""', c: 'str' }],
      [],
      [{ t: 'from', c: 'ctrl' }, { t: ' dataclasses ' }, { t: 'import', c: 'ctrl' }, { t: ' dataclass', c: 'ty' }],
      [{ t: 'import', c: 'ctrl' }, { t: ' platform' }],
      [],
      [{ t: '@dataclass(frozen=True)', c: 'dec' }],
      [{ t: 'class', c: 'kw' }, { t: ' ' }, { t: 'ToolchainInfo', c: 'ty' }, { t: ':' }],
      [{ t: '    system: ' }, { t: 'str', c: 'ty' }],
      [{ t: '    machine: ' }, { t: 'str', c: 'ty' }],
      [{ t: '    python_impl: ' }, { t: 'str', c: 'ty' }],
      [],
      [{ t: 'def', c: 'kw' }, { t: ' ' }, { t: 'detect_toolchain', c: 'fn' }, { t: '() -> ' }, { t: 'ToolchainInfo', c: 'ty' }, { t: ':' }],
      [{ t: '    return', c: 'ctrl' }, { t: ' ' }, { t: 'ToolchainInfo', c: 'ty' }, { t: '(' }],
      [{ t: '        system=platform.system().lower(),' }],
      [{ t: '        machine=platform.machine().lower(),' }],
      [{ t: '        python_impl=platform.python_implementation(),' }],
      [{ t: '    )' }],
    ],
  },
}

const current = computed(() => files[activeFile.value])
const openTabs: FileKey[] = ['setup.py', 'pyproject.toml', 'build_ext.py']
</script>

<template>
  <div class="vsc-root" role="application" aria-label="Visual Studio Code">
    <header class="vsc-titlebar">
      <div class="vsc-menubar">
        <span class="vsc-logo" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none">
            <path d="M17.5 2.5L21.5 4.4V19.6L17.5 21.5L8.2 13.7L4.4 16.6L2.5 15.6V8.4L4.4 7.4L8.2 10.3L17.5 2.5Z" fill="#007ACC" />
            <path d="M17.5 6.8L11.4 12L17.5 17.2V6.8Z" fill="#1E1E1E" />
          </svg>
        </span>
        <span>File</span>
        <span>Edit</span>
        <span>Selection</span>
        <span>View</span>
        <span>Go</span>
        <span>Run</span>
        <span>Terminal</span>
        <span>Help</span>
      </div>
      <div class="vsc-searchbox">
        <svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor" aria-hidden="true">
          <path d="M11.742 10.344a6.5 6.5 0 1 0-1.397 1.398l3.85 3.85a1 1 0 0 0 1.415-1.414l-3.868-3.834zm-5.242.656a4.5 4.5 0 1 1 0-9 4.5 4.5 0 0 1 0 9z" />
        </svg>
        <span>packaging-tools</span>
      </div>
      <div class="vsc-win-spacer"></div>
    </header>

    <div class="vsc-body">
      <aside class="vsc-activity" aria-hidden="true">
        <div class="vsc-act-item active" title="Explorer">
          <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.6">
            <path d="M4 4h9l3 3v13H4z" />
            <path d="M13 4v4h4" />
            <path d="M8 20v2h11V8h-2" opacity="0.6" />
          </svg>
        </div>
        <div class="vsc-act-item" title="Search">
          <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="1.7">
            <circle cx="10.5" cy="10.5" r="6.5" />
            <path d="M15.5 15.5L20 20" />
          </svg>
        </div>
        <div class="vsc-act-item" title="Source Control">
          <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="1.7">
            <circle cx="7" cy="6" r="2.2" />
            <circle cx="7" cy="18" r="2.2" />
            <circle cx="17" cy="10" r="2.2" />
            <path d="M7 8.2v7.6M17 12.2c0 3-3 3.5-10 3.6" />
          </svg>
          <span class="vsc-badge">2</span>
        </div>
        <div class="vsc-act-item" title="Run and Debug">
          <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="1.7">
            <path d="M8 6l10 6-10 6V6z" />
          </svg>
        </div>
        <div class="vsc-act-item" title="Extensions">
          <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="1.6">
            <rect x="4" y="4" width="7" height="7" rx="1" />
            <rect x="13" y="4" width="7" height="7" rx="1" />
            <rect x="4" y="13" width="7" height="7" rx="1" />
            <rect x="13" y="13" width="7" height="7" rx="1" />
          </svg>
        </div>
      </aside>

      <aside class="vsc-sidebar">
        <div class="vsc-side-head">
          <span>EXPLORER</span>
          <span class="vsc-dots">···</span>
        </div>
        <div class="vsc-tree-section">
          <div class="vsc-section-title">▾ PACKAGING-TOOLS</div>
          <ul class="vsc-tree">
            <li class="dir">▸ .github</li>
            <li class="dir">▾ src</li>
            <li class="dir indent-1">▾ pkgtools</li>
            <li class="file indent-2">
              <span class="py-dot">PY</span>__init__.py
            </li>
            <li
              class="file indent-2"
              :class="{ selected: activeFile === 'build_ext.py' }"
              @click="activeFile = 'build_ext.py'"
            >
              <span class="py-dot">PY</span>build_ext.py
            </li>
            <li class="dir indent-2">▸ native</li>
            <li class="dir">▸ tests</li>
            <li
              class="file"
              :class="{ selected: activeFile === 'pyproject.toml' }"
              @click="activeFile = 'pyproject.toml'"
            >
              <span class="cfg-dot">⚙</span>pyproject.toml
            </li>
            <li class="file"><span class="md-dot">M↓</span>README.md</li>
            <li class="file"><span class="txt-dot">≡</span>requirements.txt</li>
            <li
              class="file"
              :class="{ selected: activeFile === 'setup.py' }"
              @click="activeFile = 'setup.py'"
            >
              <span class="py-dot">PY</span>setup.py
              <span class="git-m">M</span>
            </li>
          </ul>
        </div>
        <div class="vsc-side-footer">
          <div class="vsc-section-title">▸ OUTLINE</div>
          <div class="vsc-section-title">▸ TIMELINE</div>
        </div>
      </aside>

      <section class="vsc-main">
        <div class="vsc-tabs">
          <button
            v-for="tab in openTabs"
            :key="tab"
            type="button"
            class="vsc-tab"
            :class="{ active: activeFile === tab }"
            @click="activeFile = tab"
          >
            <span class="py-dot" :class="{ cfg: tab.endsWith('.toml') }">
              {{ tab.endsWith('.toml') ? '⚙' : 'PY' }}
            </span>
            <span>{{ tab }}</span>
            <span v-if="tab === 'setup.py'" class="vsc-dirty">●</span>
            <span v-else class="vsc-close">×</span>
          </button>
        </div>

        <div class="vsc-breadcrumbs">
          <template v-for="(seg, idx) in current.crumb" :key="seg + idx">
            <span v-if="idx > 0" class="vsc-sep">›</span>
            <span>{{ seg }}</span>
          </template>
        </div>

        <div class="vsc-editor-wrap">
          <div class="vsc-code">
            <div
              v-for="(line, idx) in current.lines"
              :key="idx"
              class="vsc-line"
              :class="{ current: idx + 1 === current.line }"
            >
              <span class="vsc-ln">{{ idx + 1 }}</span>
              <span class="vsc-content">
                <template v-if="line.length">
                  <span
                    v-for="(tok, tidx) in line"
                    :key="tidx"
                    :class="tok.c ? 'tok-' + tok.c : ''"
                  >{{ tok.t }}</span>
                </template>
                <span v-else>&nbsp;</span>
                <span v-if="idx + 1 === current.line" class="vsc-caret" aria-hidden="true"></span>
              </span>
            </div>
          </div>

          <div class="vsc-minimap" aria-hidden="true">
            <div
              v-for="(line, idx) in current.lines"
              :key="idx"
              class="vsc-mini-row"
              :style="{ width: Math.min(92, Math.max(8, line.map((t) => t.t).join('').length * 1.1)) + '%' }"
              :class="{ empty: !line.length, active: idx + 1 === current.line }"
            ></div>
          </div>
        </div>

        <div class="vsc-panel">
          <div class="vsc-panel-tabs">
            <span>PROBLEMS</span>
            <span>OUTPUT</span>
            <span>DEBUG CONSOLE</span>
            <span class="active">TERMINAL</span>
            <span class="vsc-term-right">pwsh · venv</span>
          </div>
          <div class="vsc-terminal">
            <div class="term-line">
              <span class="term-venv">(venv)</span>
              <span class="term-path">PS D:\workspace\packaging-tools&gt;</span>
              <span> pytest -q</span>
            </div>
            <div class="term-line term-ok">..................                                                       [100%]</div>
            <div class="term-line term-ok">18 passed in 0.84s</div>
            <div class="term-line">
              <span class="term-venv">(venv)</span>
              <span class="term-path">PS D:\workspace\packaging-tools&gt;</span>
              <span> python setup.py check --metadata</span>
            </div>
            <div class="term-line">running check</div>
            <div class="term-line">
              <span class="term-venv">(venv)</span>
              <span class="term-path">PS D:\workspace\packaging-tools&gt;</span>
              <span class="term-cursor"></span>
            </div>
          </div>
        </div>
      </section>
    </div>

    <footer class="vsc-statusbar">
      <div class="vsc-sb-left">
        <span class="vsc-remote">⮂</span>
        <span>⎇ main*</span>
        <span>⟳</span>
        <span>⊗ 0  △ 0</span>
      </div>
      <div class="vsc-sb-right">
        <span>Ln {{ current.line }}, Col {{ current.col }}</span>
        <span>Spaces: 4</span>
        <span>UTF-8</span>
        <span>LF</span>
        <span>{{ current.lang }}</span>
        <span>3.12.4 ('venv')</span>
      </div>
    </footer>
  </div>
</template>

<style scoped>
.vsc-root {
  position: fixed;
  inset: 0;
  z-index: 9999;
  display: flex;
  flex-direction: column;
  background: #1e1e1e;
  color: #cccccc;
  font: 13px/1.4 'Segoe UI', system-ui, -apple-system, sans-serif;
  user-select: none;
  overflow: hidden;
}
.vsc-titlebar {
  height: 32px;
  flex: none;
  background: #323233;
  border-bottom: 1px solid #252526;
  display: grid;
  grid-template-columns: 1fr minmax(220px, 420px) 1fr;
  align-items: center;
  padding: 0 10px;
  font-size: 12px;
  color: #cccccc;
}
.vsc-menubar {
  display: flex;
  align-items: center;
  gap: 11px;
  overflow: hidden;
  white-space: nowrap;
}
.vsc-logo {
  display: inline-flex;
  align-items: center;
  margin-right: 2px;
}
.vsc-menubar > span:not(.vsc-logo) {
  padding: 2px 4px;
  border-radius: 4px;
}
.vsc-menubar > span:not(.vsc-logo):hover {
  background: rgba(255, 255, 255, 0.08);
}
.vsc-searchbox {
  height: 22px;
  background: #3c3c3c;
  border: 1px solid #4d4d4d;
  border-radius: 5px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  color: #b8b8b8;
  font-size: 12px;
}
.vsc-body {
  flex: 1;
  min-height: 0;
  display: flex;
}
.vsc-activity {
  width: 48px;
  flex: none;
  background: #333333;
  display: flex;
  flex-direction: column;
  align-items: center;
  padding-top: 4px;
}
.vsc-act-item {
  width: 48px;
  height: 46px;
  display: grid;
  place-items: center;
  color: #858585;
  position: relative;
}
.vsc-act-item.active {
  color: #ffffff;
}
.vsc-act-item.active::before {
  content: '';
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 2px;
  background: #ffffff;
}
.vsc-badge {
  position: absolute;
  right: 8px;
  bottom: 8px;
  min-width: 15px;
  height: 15px;
  padding: 0 4px;
  border-radius: 99px;
  background: #007acc;
  color: #ffffff;
  font-size: 10px;
  font-weight: 600;
  display: grid;
  place-items: center;
}
.vsc-sidebar {
  width: 232px;
  flex: none;
  background: #252526;
  border-right: 1px solid #1e1e1e;
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.vsc-side-head {
  height: 35px;
  padding: 0 14px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11px;
  letter-spacing: 0.04em;
  color: #bbbbbb;
}
.vsc-dots {
  letter-spacing: 2px;
  opacity: 0.7;
}
.vsc-tree-section {
  flex: 1;
  min-height: 0;
  overflow: auto;
}
.vsc-section-title {
  height: 24px;
  padding: 0 10px;
  display: flex;
  align-items: center;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.02em;
  color: #cccccc;
  border-top: 1px solid rgba(255, 255, 255, 0.05);
}
.vsc-tree {
  list-style: none;
  margin: 0;
  padding: 2px 0 12px;
}
.vsc-tree li {
  height: 22px;
  padding: 0 12px 0 18px;
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  color: #cccccc;
  cursor: pointer;
  white-space: nowrap;
}
.vsc-tree li.indent-1 {
  padding-left: 30px;
}
.vsc-tree li.indent-2 {
  padding-left: 44px;
}
.vsc-tree li:hover {
  background: #2a2d2e;
}
.vsc-tree li.selected {
  background: #094771;
  color: #ffffff;
}
.py-dot {
  font-size: 9px;
  font-weight: 700;
  color: #519aba;
  width: 16px;
  text-align: center;
  flex: none;
}
.py-dot.cfg,
.cfg-dot {
  color: #9da5b4;
  width: 16px;
  text-align: center;
  font-size: 12px;
}
.md-dot {
  font-size: 10px;
  font-weight: 700;
  color: #519aba;
  width: 16px;
  text-align: center;
}
.txt-dot {
  color: #9da5b4;
  width: 16px;
  text-align: center;
}
.git-m {
  margin-left: auto;
  font-size: 11px;
  font-weight: 600;
  color: #e2c08d;
}
.vsc-side-footer {
  flex: none;
}
.vsc-main {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: #1e1e1e;
}
.vsc-tabs {
  height: 35px;
  flex: none;
  background: #252526;
  display: flex;
  align-items: stretch;
  overflow-x: auto;
}
.vsc-tab {
  border: 0;
  border-radius: 0;
  border-right: 1px solid #252526;
  background: #2d2d2d;
  color: #969696;
  padding: 0 12px;
  height: 35px;
  font-size: 13px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
}
.vsc-tab:hover {
  background: #2b2b2b;
  color: #d4d4d4;
}
.vsc-tab.active {
  background: #1e1e1e;
  color: #ffffff;
  border-top: 1px solid #007acc;
}
.vsc-dirty {
  font-size: 9px;
  color: #cccccc;
  margin-left: 2px;
}
.vsc-close {
  font-size: 14px;
  opacity: 0.65;
  margin-left: 2px;
}
.vsc-breadcrumbs {
  height: 22px;
  flex: none;
  padding: 0 16px;
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: #a9a9a9;
  background: #1e1e1e;
  border-bottom: 1px solid #252526;
}
.vsc-sep {
  opacity: 0.6;
}
.vsc-editor-wrap {
  flex: 1;
  min-height: 0;
  display: flex;
  overflow: hidden;
  --scrollbar-thumb: rgba(121, 121, 121, 0.35);
  --scrollbar-thumb-hover: rgba(121, 121, 121, 0.55);
}
.vsc-code {
  flex: 1;
  min-width: 0;
  overflow: auto;
  padding: 8px 0 24px;
  font: 13.5px/1.55 Consolas, 'Cascadia Code', 'Fira Code', 'JetBrains Mono', monospace;
  user-select: text;
}
.vsc-line {
  display: flex;
  align-items: baseline;
  padding-right: 16px;
  white-space: pre;
}
.vsc-line.current {
  background: rgba(255, 255, 255, 0.045);
}
.vsc-ln {
  width: 52px;
  flex: none;
  padding-right: 16px;
  text-align: right;
  color: #858585;
  font-size: 12.5px;
  user-select: none;
}
.vsc-line.current .vsc-ln {
  color: #c6c6c6;
}
.vsc-content {
  color: #d4d4d4;
}
.tok-kw {
  color: #569cd6;
}
.tok-ctrl {
  color: #c586c0;
}
.tok-fn {
  color: #dcdcaa;
}
.tok-ty {
  color: #4ec9b0;
}
.tok-str {
  color: #ce9178;
}
.tok-num {
  color: #b5cea8;
}
.tok-cm {
  color: #6a9955;
}
.tok-var {
  color: #9cdcfe;
}
.tok-op {
  color: #d4d4d4;
}
.tok-dec {
  color: #dcdcaa;
}
.vsc-caret {
  display: inline-block;
  width: 1.5px;
  height: 15px;
  background: #aeafad;
  vertical-align: -2px;
  margin-left: 1px;
  animation: vsc-blink 1.1s steps(1) infinite;
}
.vsc-minimap {
  width: 78px;
  flex: none;
  background: #1e1e1e;
  border-left: 1px solid #252526;
  padding: 10px 8px;
  display: flex;
  flex-direction: column;
  gap: 2.5px;
  overflow: hidden;
  opacity: 0.55;
}
.vsc-mini-row {
  height: 2px;
  border-radius: 1px;
  background: #6c7079;
}
.vsc-mini-row.empty {
  background: transparent;
}
.vsc-mini-row.active {
  background: #007acc;
}
.vsc-panel {
  height: 175px;
  flex: none;
  border-top: 1px solid #3c3c3c;
  background: #1e1e1e;
  display: flex;
  flex-direction: column;
}
.vsc-panel-tabs {
  height: 32px;
  padding: 0 16px;
  display: flex;
  align-items: center;
  gap: 20px;
  font-size: 11px;
  color: #969696;
  border-bottom: 1px solid #2b2b2b;
}
.vsc-panel-tabs span.active {
  color: #e7e7e7;
  height: 100%;
  display: inline-flex;
  align-items: center;
  border-bottom: 1px solid #e7e7e7;
}
.vsc-term-right {
  margin-left: auto;
  font-size: 11px;
  color: #a0a0a0;
}
.vsc-terminal {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 8px 16px;
  font: 12.5px/1.6 Consolas, 'Cascadia Code', monospace;
  color: #cccccc;
}
.term-line {
  white-space: pre-wrap;
}
.term-venv {
  color: #4ec9b0;
  margin-right: 4px;
}
.term-path {
  color: #9cdcfe;
}
.term-ok {
  color: #6a9955;
}
.term-cursor {
  display: inline-block;
  width: 7px;
  height: 13px;
  background: #cccccc;
  vertical-align: -2px;
  margin-left: 4px;
  animation: vsc-blink 1.1s steps(1) infinite;
}
.vsc-statusbar {
  height: 22px;
  flex: none;
  background: #007acc;
  color: #ffffff;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 10px 0 0;
  font-size: 12px;
}
.vsc-sb-left,
.vsc-sb-right {
  display: flex;
  align-items: center;
  gap: 12px;
}
.vsc-remote {
  background: #16825d;
  height: 22px;
  padding: 0 10px;
  display: inline-flex;
  align-items: center;
  font-size: 11px;
}
@keyframes vsc-blink {
  0%,
  49% {
    opacity: 1;
  }
  50%,
  100% {
    opacity: 0;
  }
}
</style>
