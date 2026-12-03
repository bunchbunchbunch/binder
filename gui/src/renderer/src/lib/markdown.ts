// What the response renderer reads off the markdown tree to color it (config.json answerColors).

export type HastNode = { type: string; value?: string; tagName?: string; properties?: { className?: unknown }; children?: HastNode[] };

export function textOf(node: HastNode | undefined): string {
  if (!node) return '';
  if (node.type === 'text') return node.value ?? '';
  return (node.children ?? []).map(textOf).join('');
}

/** The kind of note a quote opens with ("**Warning:** ...", "[!NOTE]"), which picks its color; null for a plain quote. */
export function calloutKind(text: string): 'note' | 'tip' | 'warn' | null {
  const m = /^\s*(?:\[!(\w+)\]|(\w+):)/.exec(text);
  const word = (m?.[1] ?? m?.[2] ?? '').toLowerCase();
  if (word === 'note' || word === 'important') return 'note';
  if (word === 'tip') return 'tip';
  if (word === 'warning' || word === 'caution') return 'warn';
  return null;
}

/** Whether a list item opens with bold text ("**Fix the check.** Use ..."), its lead phrase. Bold further in does not count. */
export function leadsBold(node: HastNode | undefined): boolean {
  const first = node?.children?.find((c) => !(c.type === 'text' && !c.value?.trim()));
  if (first?.tagName === 'p') return leadsBold(first);
  return first?.tagName === 'strong';
}
