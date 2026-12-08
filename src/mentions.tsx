import { createContext, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { api, desktop } from './api.ts';
import type { Person, UserProfile } from './model.ts';
import { splitMentions } from './gitlab-markdown.ts';
import { Recent } from './recent.ts';
import { useResource } from './resource.ts';
import { Avatar } from './ui.tsx';

type MentionAccount = { viewer: Person; gitlabUrl: string | null; profiles: Recent<UserProfile | null> };
const Context = createContext<MentionAccount | null>(null);

export const useGitLabUrl = () => useContext(Context)?.gitlabUrl;

export function MentionProvider({ viewer, gitlabUrl, children }: { viewer: Person; gitlabUrl: string | null; children: ReactNode }) {
  const profiles = useMemo(() => new Recent<UserProfile | null>(5 * 60_000, 200), [viewer.id, gitlabUrl]);
  return <Context.Provider value={{ viewer, gitlabUrl, profiles }}>{children}</Context.Provider>;
}

export function InlineMentions({ text, link = false }: { text: string; link?: boolean }) {
  if (!text.includes('@')) return text;
  return <>{splitMentions(text).map((part, i) => typeof part === 'string' ? part :
    <PersonMention key={i} username={part.username} link={link} />)}</>;
}

export function PersonMention({ username, link = true }: { username: string; link?: boolean }) {
  const account = useContext(Context);
  const name = username.toLowerCase();
  const own = account?.viewer.username.toLowerCase() === name;
  const id = useId();
  const anchor = useRef<HTMLSpanElement>(null);
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [ready, setReady] = useState(false);
  const [placement, setPlacement] = useState<CSSProperties>();
  const active = !dismissed && (hovered || focused);
  const visible = active && ready;
  const data = useResource('profile:' + name, () => account!.profiles.get(name, () => api.userProfile(name)), Boolean(account && visible));
  const profile = data.data ?? (own ? account?.viewer : undefined);
  const href = data.data?.webUrl || (account?.gitlabUrl && new URL(encodeURIComponent(username),
    account.gitlabUrl.replace(/\/$/, '') + '/').href) || undefined;

  useEffect(() => () => clearTimeout(leaveTimer.current), []);
  useEffect(() => {
    if (!active) { setReady(false); return; }
    const timer = setTimeout(() => setReady(true), focused ? 0 : 130);
    return () => clearTimeout(timer);
  }, [active, focused]);

  useLayoutEffect(() => {
    if (!visible) return;
    const place = () => {
      const bounds = anchor.current?.getBoundingClientRect();
      if (!bounds) return;
      const width = Math.min(250, window.innerWidth - 24);
      const above = bounds.bottom + 100 > window.innerHeight && bounds.top > 100;
      setPlacement({
        left: Math.max(12, Math.min(bounds.left, window.innerWidth - width - 12)),
        top: above ? bounds.top - 5 : bounds.bottom + 5,
        transform: above ? 'translateY(-100%)' : undefined,
      });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => { window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true); };
  }, [visible]);

  return <span ref={anchor} className={'person-mention' + (own ? ' own' : '')}
    onMouseEnter={() => { clearTimeout(leaveTimer.current); setHovered(true); setDismissed(false); }}
    onMouseLeave={() => { leaveTimer.current = setTimeout(() => setHovered(false), 130); }}
    onKeyDown={event => {
      if (event.key === 'Escape' && active) { event.preventDefault(); event.stopPropagation(); setDismissed(true); }
    }}>
    {link ? <a className="mention-chip" href={href} tabIndex={href ? undefined : 0} target="_blank" rel="noopener noreferrer"
      aria-describedby={visible ? id : undefined}
      onFocus={() => { setFocused(true); setDismissed(false); }} onBlur={() => setFocused(false)}
      onClick={desktop && href ? event => { event.preventDefault(); void api.open(href); } : undefined}>@{username}</a> :
      <span className="mention-chip" aria-describedby={visible ? id : undefined}>@{username}</span>}
    {visible && placement && <span className="mention-card" style={placement} role="tooltip" id={id}>
      {profile ? <>
        <Avatar user={profile} />
        <span className="mention-person"><strong>{profile.name}</strong><small>@{profile.username}{own && ' · You'}</small></span>
      </> : <span className="mention-person"><strong>@{username}</strong>
        <small>{data.error ? 'GitLab profile unavailable' : data.data === null ? 'No GitLab user found' : 'Loading GitLab profile…'}</small></span>}
    </span>}
  </span>;
}
