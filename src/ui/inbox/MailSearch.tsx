import { useEffect, useRef, useState } from "react";
import type { Account, FetchedThread, ListThreadsRequest, Thread } from "../../contracts";
import "./mailSearch.css";

interface Props {
  accounts: Account[];
  threads: Thread[];
  fetched?: Record<string, FetchedThread>;
  search?: (query: ListThreadsRequest) => Promise<Thread[]>;
  incomplete: boolean;
  selectedId: string | null;
  onPopout?: (thread: Thread) => void;
  onSelect: (thread: Thread) => void;
  onClose: () => void;
}

export function MailSearch({ accounts, threads, fetched, search, incomplete, selectedId, onSelect, onPopout, onClose }: Props) {
  const [text, setText] = useState("");
  const [sender, setSender] = useState("");
  const [account, setAccount] = useState("");
  const [files, setFiles] = useState(false);
  const [results, setResults] = useState<Thread[]>([]);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const request = useRef(0);
  // Native queries read the local store directly. Inbox refreshes should not
  // invalidate a paged search or reset its reading position.
  const demoThreads = search ? undefined : threads;
  const demoResults = useRef<Thread[]>([]);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { input.current?.focus(); }, []);
  useEffect(() => {
    const current = ++request.current;
    setLoading(true); setError(false); setResults([]); setMore(false);
    const timer = window.setTimeout(() => {
      const query: ListThreadsRequest = { text: text.trim() || null, sender: sender.trim() || null, account_id: account || null, has_attachments: files, limit: 100, before: null };
      const local = () => (demoThreads ?? []).filter((thread) => {
        const messages = fetched?.[thread.id]?.messages ?? [];
        const haystack = [thread.subject, thread.snippet, ...messages.flatMap((m) => [m.subject, m.snippet, m.body_text ?? "", m.body_html ?? ""])].join(" ").toLowerCase();
        return !thread.is_trashed && (!account || thread.account_id === account) && (!text.trim() || haystack.includes(text.trim().toLowerCase())) && (!sender.trim() || messages.some((m) => `${m.from_addr.name ?? ""} ${m.from_addr.email}`.toLowerCase().includes(sender.trim().toLowerCase()))) && (!files || messages.some((m) => m.has_attachments));
      });
      if (!search) demoResults.current = local();
      void (search ? search(query) : Promise.resolve(demoResults.current.slice(0, 100))).then((items) => {
        if (current !== request.current) return;
        setResults(items); setMore(items.length === 100); setLoading(false);
      }).catch(() => { if (current === request.current) { setError(true); setLoading(false); } });
    }, 150);
    return () => { window.clearTimeout(timer); request.current++; };
  }, [text, sender, account, files, search, demoThreads, fetched]);
  const loadMore = async () => {
    const last = results[results.length - 1];
    if (!last || loading) return;
    const current = request.current;
    setLoading(true); setError(false);
    try {
      const query: ListThreadsRequest = { text: text.trim() || null, sender: sender.trim() || null, account_id: account || null, has_attachments: files, limit: 100, before: [last.last_message_at, last.id] };
      const items = search ? await search(query) : demoResults.current.slice(results.length, results.length + 100);
      if (current !== request.current) return;
      setResults((previous) => [...previous, ...items.filter((item) => !previous.some((p) => p.id === item.id))]);
      setMore(items.length === 100);
    } catch { if (current === request.current) setError(true); }
    finally { if (current === request.current) setLoading(false); }
  };
  return <div className="mail-search" onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}>
    <div className="mail-search-fields">
      <label>Search local mail<input ref={input} type="search" value={text} onChange={(e) => setText(e.target.value)} /></label>
      <label>Sender<input type="search" value={sender} onChange={(e) => setSender(e.target.value)} /></label>
      <label>Account<select value={account} onChange={(e) => setAccount(e.target.value)}><option value="">All accounts</option>{accounts.map((a) => <option key={a.id} value={a.id}>{a.display_name ?? a.email}</option>)}</select></label>
      <label><input type="checkbox" checked={files} onChange={(e) => setFiles(e.target.checked)} /> Has files</label>
      <button type="button" onClick={onClose}>Close search</button>
    </div>
    <p className="mail-search-scope">Searching locally stored mail across categories, including archived mail. {incomplete ? "Sync is incomplete; results may be missing." : "Only synced mail is searchable."}</p>
    <div className="mail-search-results" aria-label="Mail search results">
      <p role="status">{loading ? (results.length > 0 ? "Loading more local mail…" : "Searching local mail…") : error ? "Search failed. Change a filter to retry." : `${results.length} loaded ${results.length === 1 ? "result" : "results"}${more ? "; more may be available" : ""}`}</p>
      {!loading && !error && results.length === 0 && <p>No matching local mail.</p>}
      {results.map((thread) => <button type="button" key={thread.id} aria-pressed={selectedId === thread.id} onDoubleClick={() => onPopout?.(thread)} onClick={() => onSelect(thread)}><strong>{thread.subject || "(No subject)"}</strong><span>{thread.participants.map((p) => p.name || p.email).join(", ")} · {accounts.find((a) => a.id === thread.account_id)?.email}</span><span>{thread.snippet}</span></button>)}
      {more && <button type="button" disabled={loading} onClick={() => void loadMore()}>Load more results</button>}
    </div>
  </div>;
}
