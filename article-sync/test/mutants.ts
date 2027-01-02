import { spawn } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { fileURLToPath } from 'node:url'

type Mutant = { name: string; breaks: string; file: string; find: string; replace: string; then?: { find: string; replace: string }; test?: string }

const STATE = 'src/client/state.ts'
const EDITOR = 'src/client/editor.ts'
const ARTICLES = 'src/server/articles.ts'

const MUTANTS: Mutant[] = [
  {
    name: '公開済みの記事は、下書きが届くたびに公開する',
    breaks: 'published-without-order',
    file: ARTICLES,
    find: 'UPDATE articles SET rev = rev + 1, text = ?, ${rememberOp},',
    replace:
      "UPDATE articles SET rev = rev + 1, text = ?1, last_ops = json_set(last_ops, '$.\"' || ?2 || '\"', ?3), job_op = CASE WHEN main_oid IS NULL THEN job_op ELSE ?3 END, job_kind = CASE WHEN main_oid IS NULL THEN job_kind ELSE 'publish' END, job_text = CASE WHEN main_oid IS NULL THEN job_text ELSE ?1 END,",
  },
  {
    name: '公開の処理中に届いた編集まで公開する',
    breaks: 'published-without-order',
    file: ARTICLES,
    find: 'job_text AS text, main_oid',
    replace: 'text AS text, main_oid',
  },
  { name: '公開を受け付けても版番号を進めない', breaks: 'order-accepted-twice', file: ARTICLES, find: "SET rev = rev + 1, ${rememberOp}, job_op = ?, job_kind = 'publish'", replace: "SET ${rememberOp}, job_op = ?, job_kind = 'publish'" },
  { name: '済んだコミットを履歴で確かめない', breaks: 'committed-twice', file: ARTICLES, find: 'landed.includes(op) || ', replace: '' },
  {
    name: '処理の確認をmainの読み取りより先にする',
    breaks: 'a job paused at any step cannot bring back an article deleted meanwhile',
    test: 'test/jobs.test.ts',
    then: { find: '  if (!job) return true\n', replace: '  if (!job) return true\n  const { head, file, landed } = await main.read(id)\n' },
    file: ARTICLES,
    find: 'const { head, file, landed } = await main.read(id)\n  const job = await db',
    replace: 'const job = await db',
  },
  { name: '版番号を照合せず上書きする', breaks: 'text-lost', file: ARTICLES, find: 'WHERE id = ? AND rev = ? AND (? IS NULL OR', replace: 'WHERE id = ? AND ? >= 0 AND (? IS NULL OR' },
  { name: '削除しても下書きをすぐ消さない', breaks: 'deleted-draft-remains', file: ARTICLES, find: 'SET rev = rev + 1, text = NULL, ${rememberOp}', replace: 'SET rev = rev + 1, ${rememberOp}' },
  { name: '削除された記事に未送信の文字を自動で送る', breaks: 'deleted-article-revived', file: STATE, find: 'return merged === null ? { ...state, theirs: remote }', replace: 'return merged === null ? remote.text === null ? { ...state, base: remote } : { ...state, theirs: remote }' },
  { name: '競合したら相手側だけを残す', breaks: 'text-lost', file: STATE, find: 'return merged === null ? { ...state, theirs: remote }', replace: 'return merged === null ? { ...state, text: remote.text, base: remote }' },
  { name: '届いたか分からない送信を、届かなかったとみなす', breaks: 'needless-choice', file: STATE, find: "if (op === state.sending?.op) return { kind: 'acknowledged', text: state.sending.text }", replace: '' },
  { name: '落ちた回の送信を、確かめずに元の本文とみなす', breaks: 'text-lost', file: STATE, find: 'const builtOnDisk = state.ancestor !== null && op.startsWith(operationId(state.ancestor.savedAs, \'\'))', replace: 'const builtOnDisk = state.ancestor !== null' },
  { name: '保存を3秒後にする', breaks: 'unsaved-without-notice', file: EDITOR, find: 'const SAVE_DELAY_MS = 300', replace: 'const SAVE_DELAY_MS = 3_000' },
  { name: '保存の失敗を知らせない', breaks: 'unsaved-without-notice', file: EDITOR, find: 'this.#storageFailed = true', replace: 'this.#storageFailed = false' },
  { name: '変換中でも別端末の変更を反映する', breaks: 'text-changed-while-composing', file: EDITOR, find: 'while (this.#composition) await this.#composition.promise', replace: '' },
  { name: '使用中でも編集を始める', breaks: 'two-tabs-editing', file: EDITOR, find: 'this.#deps.locks.request(`article:${this.#id}`', replace: 'this.#deps.locks.request(`article:${this.#deps.newId()}`' },
  { name: '閉じたタブの未送信分を送らない', breaks: 'closed-tab-not-sent', file: EDITOR, find: 'if (!saved || ', replace: 'if (saved || ' },
  { name: '行末の空白を削る', breaks: 'unknown-syntax-changed', file: 'src/shared/merge.ts', find: "return lines.join('\\n')", replace: "return lines.map((line) => line.trimEnd()).join('\\n')" },
  {
    name: '選択画面が古くても、そのまま確定する',
    breaks: 'text-lost',
    file: STATE,
    find: 'if (current && current.mine === seen.mine && current.theirs === seen.theirs) return',
    replace: 'if (current) return',
  },
  { name: '満杯の端末でも、送信を試さず閉じる', breaks: 'text-lost', file: EDITOR, find: 'if (!this.#isKept()) return false', replace: '', then: { find: 'if (this.#isKept() || !(await this.syncNow())) break', replace: 'break' } },
  {
    name: 'GitHub上で削除されていて取りやめたことを知らせない',
    breaks: 'every device is told when a publish was dropped because the article was deleted on GitHub',
    test: 'test/editor.test.ts',
    file: ARTICLES,
    find: "refusal = 'deleted-on-main'",
    replace: 'refusal = NULL',
  },
  {
    name: '統合できないとき、今の本文を捨てる（手直しだけ残す）',
    breaks: 'text-lost',
    file: STATE,
    find: 'merged === null ? { ...state, text, local: state.text } : input(state, merged)',
    replace: 'merged === null ? { ...state, text } : input(state, merged)',
  },
  {
    name: '統合できないとき、手直しを捨てる（今の本文だけ残す）',
    breaks: 'text-lost',
    file: STATE,
    find: 'merged === null ? { ...state, text, local: state.text } : input(state, merged)',
    replace: 'merged === null ? state : input(state, merged)',
  },
  {
    name: '落ちた回の送信が届いていたら、手直しの選択を済んだとみなす',
    breaks: 'text-lost',
    file: STATE,
    find: '{ ...state, base, lastOp: snapshot.lastOp,',
    replace: "{ ...state, base, local: origin.kind === 'lost-session' && origin.text !== null ? null : state.local, lastOp: snapshot.lastOp,",
  },
]

const root = fileURLToPath(new URL('..', import.meta.url))
const work = `${root}.mutants`
const only = process.argv[2]
const chosen = MUTANTS.map((mutant, index) => ({ mutant, index })).filter(({ index }) => !only || index === Number(only))

function prepare({ mutant, index }: (typeof chosen)[number]) {
  const folder = `${work}/${index}`
  mkdirSync(folder, { recursive: true })
  for (const name of ['src', 'test', 'schema.sql', 'package.json']) cpSync(`${root}${name}`, `${folder}/${name}`, { recursive: true })

  const path = `${folder}/${mutant.file}`
  let source = readFileSync(path, 'utf8')
  for (const { find, replace } of [mutant, ...(mutant.then ? [mutant.then] : [])]) {
    if (source.split(find).length !== 2) throw new Error(`mutant ${index} does not match exactly one place`)
    source = source.replace(find, () => replace)
  }
  writeFileSync(path, source)
  return folder
}

const RUNS = 4000

async function check(folder: string, { test }: Mutant): Promise<string> {
  const args = test ? ['--test', '--test-reporter=tap', test] : ['test/simulate.ts', '--runs', String(RUNS), '--jobs', '4']
  const child = spawn(process.execPath, args, { cwd: folder })
  let output = ''
  child.stdout.on('data', (chunk) => (output += chunk))
  child.stderr.on('data', (chunk) => (output += chunk))
  await new Promise((resolve) => child.on('exit', resolve))
  return output
}

type Broken = { rule: string; detail: string }

function brokenRules(output: string, { test }: Mutant): Broken[] {
  if (test) return [...output.matchAll(/^not ok \d+ - (.+)$/gm)].map(([, rule]) => ({ rule: rule!, detail: `in ${test}` }))
  return [...output.matchAll(/^ {2}([\w-]+): (\d+) runs, seeds (\d+)/gm)].map(([, rule, runs, seed]) => ({ rule: rule!, detail: `${runs}/${RUNS} runs, first seed ${seed}` }))
}

rmSync(work, { recursive: true, force: true })
const queue = [...chosen]
const lines: string[] = []
let survived = 0
await Promise.all(
  Array.from({ length: Math.max(1, Math.floor(availableParallelism() / 4) - 1) }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const output = await check(prepare(next), next.mutant)
      const broken = brokenRules(output, next.mutant)
      const expected = broken.find(({ rule }) => rule === next!.mutant.breaks)
      if (!expected) survived++
      const others = broken.filter((b) => b !== expected).map(({ rule }) => rule)
      lines[next.index] = [
        expected ? 'CAUGHT' : 'NOT CAUGHT',
        `#${next.index} ${next.mutant.name}`,
        expected ? `${expected.rule}: ${expected.detail}` : `wanted ${next.mutant.breaks}\n${output}`,
        ...(others.length ? [`also ${others.join(', ')}`] : []),
      ].join(' | ')
    }
  }),
)
rmSync(work, { recursive: true, force: true })
console.log(lines.filter(Boolean).join('\n'))
console.log(`${chosen.length - survived} of ${chosen.length} deliberate bugs were caught`)
process.exitCode = survived ? 1 : 0
