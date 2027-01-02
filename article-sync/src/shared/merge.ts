type Edit = { from: number; to: number; lines: string[] }

const MAX_DIFF_CELLS = 4_000_000

function diffLines(base: string[], next: string[]): Edit[] {
  let head = 0
  while (head < base.length && head < next.length && base[head] === next[head]) head++

  let baseEnd = base.length
  let nextEnd = next.length
  while (baseEnd > head && nextEnd > head && base[baseEnd - 1] === next[nextEnd - 1]) {
    baseEnd--
    nextEnd--
  }

  const before = base.slice(head, baseEnd)
  const after = next.slice(head, nextEnd)
  if (before.length * after.length > MAX_DIFF_CELLS) return [{ from: head, to: baseEnd, lines: after }]
  return diffMiddle(before, after).map(({ from, to, lines }) => ({ from: from + head, to: to + head, lines }))
}

function diffMiddle(before: string[], after: string[]): Edit[] {
  const width = after.length + 1
  const common = new Uint32Array((before.length + 1) * width)
  const at = (i: number, j: number) => common[i * width + j] ?? 0
  for (let i = before.length - 1; i >= 0; i--)
    for (let j = after.length - 1; j >= 0; j--)
      common[i * width + j] = before[i] === after[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1))

  const edits: Edit[] = []
  let open: Edit | null = null
  let i = 0
  let j = 0
  while (i < before.length || j < after.length) {
    if (i < before.length && j < after.length && before[i] === after[j]) {
      open = null
      i++
      j++
      continue
    }

    if (!open) {
      open = { from: i, to: i, lines: [] }
      edits.push(open)
    }
    if (j >= after.length || (i < before.length && at(i + 1, j) >= at(i, j + 1))) open.to = ++i
    else open.lines.push(after[j++] ?? '')
  }
  return edits
}

const isInsertion = (edit: Edit) => edit.from === edit.to

function isIndependent(a: Edit, b: Edit): boolean {
  if (isInsertion(a) || isInsertion(b)) return a.to < b.from || b.to < a.from
  return a.to <= b.from || b.to <= a.from
}

const isSameEdit = (a: Edit, b: Edit) => a.from === b.from && a.to === b.to && a.lines.join('\n') === b.lines.join('\n') && a.lines.length === b.lines.length

/** Merges two edits of `base` line by line. Returns null when both changed the same place. */
export function merge3(base: string, mine: string, theirs: string): string | null {
  if (mine === theirs || theirs === base) return mine
  if (mine === base) return theirs

  const lines = base.split('\n')
  const accepted = diffLines(lines, mine.split('\n'))
  const mineCount = accepted.length
  for (const edit of diffLines(lines, theirs.split('\n'))) {
    const overlapping = accepted.slice(0, mineCount).filter((other) => !isIndependent(edit, other))
    if (overlapping.length === 0) accepted.push(edit)
    else if (overlapping.length > 1 || !isSameEdit(overlapping[0]!, edit)) return null
  }

  accepted.sort((a, b) => b.from - a.from)
  for (const edit of accepted) lines.splice(edit.from, edit.to - edit.from, ...edit.lines)
  return lines.join('\n')
}
