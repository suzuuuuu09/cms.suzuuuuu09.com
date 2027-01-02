import assert from 'node:assert/strict'
import { test } from 'node:test'
import { merge3 } from '../src/shared/merge.ts'
import { createRng } from './world.ts'

const BASE = ['---', 'title: 旅', 'date: 2027-01-01', 'unknown:   [1,  2]', '---', '', '一段落', '', '二段落  ', ''].join('\n')

test('changes in different places are both kept, and everything else is untouched', () => {
  const mine = BASE.replace('一段落', '一段落を直した')
  const theirs = BASE.replace('title: 旅', 'title: 冬の旅')
  assert.equal(merge3(BASE, mine, theirs), mine.replace('title: 旅', 'title: 冬の旅'))
})

test('changes of neighbouring frontmatter lines do not conflict', () => {
  const mine = BASE.replace('title: 旅', 'title: 夏')
  const theirs = BASE.replace('2027-01-01', '2027-02-02')
  assert.equal(merge3(BASE, mine, theirs), mine.replace('2027-01-01', '2027-02-02'))
})

test('different changes of one line, and different insertions at one place, are conflicts', () => {
  assert.equal(merge3(BASE, BASE.replace('旅', '夏'), BASE.replace('旅', '冬')), null)
  assert.equal(merge3('a\nb', 'a\nx\nb', 'a\ny\nb'), null)
})

test('the same change on both sides is applied once', () => {
  const same = BASE.replace('旅', '夏')
  assert.equal(merge3(BASE, `${same}\n追記`, same), `${same}\n追記`)
})

test('CRLF line ends, a missing final newline, and a BOM survive', () => {
  const base = '\uFEFFa\r\nb\r\nc\r\nd'
  assert.equal(merge3(base, base.replace('a', 'A'), base.replace('d', 'D')), '\uFEFFA\r\nb\r\nc\r\nD')
})

test('random separate edits always merge into the text that contains both', () => {
  const rng = createRng(1)
  for (let round = 0; round < 2000; round++) {
    const base = Array.from({ length: 12 }, () => rng.pick(['', 'a', 'b', 'c']))
    const change = (lines: string[], from: number, to: number, word: string) => {
      const at = from + rng.int(to - from)
      const how = rng.int(3)
      return lines.toSpliced(at, how === 0 ? 0 : 1, ...(how === 1 ? [] : [`${word}${round}`]))
    }
    const tail = base.slice(6)
    const head = base.slice(0, 5)
    const middle = [`分け目${round}`]
    const newHead = change(head, 0, 5, '前')
    const newTail = change(tail, 1, 6, '後')
    const join = (...parts: string[][]) => parts.flat().join('\n')
    assert.equal(merge3(join(head, middle, tail), join(newHead, middle, tail), join(head, middle, newTail)), join(newHead, middle, newTail))
  }
})
