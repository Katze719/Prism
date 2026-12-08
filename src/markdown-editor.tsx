import { Bold, CheckSquare, Code2, FileCode, Heading, Italic, Link2, List, ListOrdered, Quote, Strikethrough } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import Markdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { api, desktop } from './api.ts';
import { rehypeCollapsibleSections } from './collapsible-markdown.ts';
import { rehypeGitLabReferences } from './gitlab-markdown.ts';
import { PersonMention, useGitLabUrl } from './mentions.tsx';

export function RichText({ text, base, projectPath }: { text: string; base: string; projectPath?: string }) {
  const gitlabUrl = useGitLabUrl();
  const link = (value?: string) => {
    const safe = value && defaultUrlTransform(value);
    if (!safe) return '';
    try {
      const url = new URL(safe, base || window.location.origin);
      return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : '';
    } catch { return ''; }
  };
  const anchor = (url: string, label: ReactNode) => url ?
    <a href={url} target="_blank" rel="noopener noreferrer" onClick={desktop ? event => { event.preventDefault(); void api.open(url); } : undefined}>{label}</a> : label;
  const collapsible = /<details[\s>]/i.test(text);
  return <div className="markdown"><Markdown skipHtml remarkPlugins={[remarkGfm]}
    remarkRehypeOptions={collapsible ? { clobberPrefix: '' } : undefined}
    rehypePlugins={[...(collapsible ? [rehypeCollapsibleSections] : []), [rehypeGitLabReferences, { base, gitlabUrl, projectPath }]]} components={{
    a: ({ href, children }) => anchor(link(href), children),
    img: ({ src, alt }) => anchor(link(src), alt || 'Open attachment'),
    span: ({ node, children, ...props }) => {
      const username = node?.properties.dataGitlabMention;
      return typeof username === 'string' ? <PersonMention username={username} /> : <span {...props}>{children}</span>;
    },
  }}>{text}</Markdown></div>;
}

const tools = [
  { label: 'Heading', Icon: Heading, line: '### ', sample: 'Heading' },
  { label: 'Bold', Icon: Bold, before: '**', after: '**', sample: 'bold text', shortcut: 'b' },
  { label: 'Italic', Icon: Italic, before: '*', after: '*', sample: 'italic text', shortcut: 'i' },
  { label: 'Strikethrough', Icon: Strikethrough, before: '~~', after: '~~', sample: 'text' },
  { label: 'Link', Icon: Link2, before: '[', after: '](https://)', sample: 'link text', shortcut: 'k' },
  { label: 'Quote', Icon: Quote, line: '> ', sample: 'Quote' },
  { label: 'Inline code', Icon: Code2, before: '`', after: '`', sample: 'code' },
  { label: 'Code block', Icon: FileCode, before: '```\n', after: '\n```', sample: 'code', block: true },
  { label: 'Bulleted list', Icon: List, line: '- ', sample: 'List item' },
  { label: 'Numbered list', Icon: ListOrdered, line: '1. ', sample: 'List item' },
  { label: 'Task list', Icon: CheckSquare, line: '- [ ] ', sample: 'Task' },
];
const maxLength = 50_000;

export function MarkdownEditor({ label, value, onChange, base, projectPath, placeholder, rows = 5, disabled, name }: {
  label: string; value: string; onChange: (text: string) => void; base: string;
  projectPath?: string; placeholder?: string; rows?: number; disabled?: boolean; name?: string;
}) {
  const [preview, setPreview] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const selection = useRef<[number, number] | null>(null);
  useLayoutEffect(() => {
    if (selection.current && input.current) {
      input.current.focus({ preventScroll: true });
      input.current.setSelectionRange(...selection.current);
      selection.current = null;
    }
  }, [value]);
  const format = (tool: typeof tools[number]) => {
    const area = input.current;
    if (!area) return;
    let { selectionStart: start, selectionEnd: end } = area;
    if (tool.line || tool.block) {
      start = start === 0 ? 0 : value.lastIndexOf('\n', start - 1) + 1;
      if (end === start || value[end - 1] !== '\n') {
        const lineEnd = value.indexOf('\n', end);
        end = lineEnd === -1 ? value.length : lineEnd;
      } else end -= 1;
    }
    const chosen = value.slice(start, end) || tool.sample;
    const before = tool.before ?? tool.line ?? '';
    const after = tool.after ?? '';
    const content = tool.line ? chosen.replaceAll('\n', '\n' + tool.line) : chosen;
    if (start >= before.length && start !== end && before && before === after &&
      value.slice(start - before.length, start) === before && value.slice(end, end + after.length) === after &&
      value[start - before.length - 1] !== before[0] && value[end + after.length] !== after[0]) {
      selection.current = [start - before.length, end - before.length];
      onChange(value.slice(0, start - before.length) + content + value.slice(end + after.length));
      return;
    }
    const newValue = value.slice(0, start) + before + content + after + value.slice(end);
    if (newValue.length > maxLength) return;
    const from = start + before.length;
    const urlStart = from + content.length + 2;
    selection.current = tool.shortcut === 'k' && start !== end ? [urlStart, urlStart + 'https://'.length] : [from, from + content.length];
    onChange(newValue);
  };
  const shortcut = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!(event.metaKey || event.ctrlKey) || event.altKey || event.nativeEvent.isComposing) return;
    const tool = tools.find(item => item.shortcut === event.key.toLowerCase());
    if (tool) { event.preventDefault(); format(tool); }
  };
  return <div className="markdown-editor">
    <div className="record-tabs">
      <button type="button" aria-pressed={!preview} onClick={() => setPreview(false)}>Write</button>
      <button type="button" aria-pressed={preview} onClick={() => setPreview(true)}>Preview</button>
    </div>
    {preview ? <div className="markdown-preview">
      {value.trim() ? <RichText text={value} base={base} projectPath={projectPath} /> : <p className="muted">Nothing to preview.</p>}
    </div> : <>
      <div className="markdown-tools" role="group" aria-label="Markdown formatting">
        {tools.map(tool => <button key={tool.label} className="icon-button" type="button" title={tool.label}
          aria-label={tool.label} disabled={disabled} onMouseDown={event => event.preventDefault()} onClick={() => format(tool)}>
          <tool.Icon size={16} />
        </button>)}
      </div>
      <textarea ref={input} aria-label={label} placeholder={placeholder} rows={rows} maxLength={maxLength} value={value}
        disabled={disabled} onChange={event => onChange(event.target.value)} onKeyDown={shortcut} />
    </>}
    {name && <input type="hidden" name={name} value={value} />}
  </div>;
}
