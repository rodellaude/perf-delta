import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Database,
  Loader2,
  MessageSquare,
  Send,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type { PerformanceTestRun } from '../types/performance';
import { synthesizeExecutiveSummary } from '../utils/executiveSummary';

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  sqlUsed?: string | null;
  rowCount?: number;
  provider?: string;
  error?: boolean;
}

interface AiChatDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  run: PerformanceTestRun;
  baselineRuns: PerformanceTestRun[];
  selectedApp: string;
  isAdmin: boolean;
}

const STARTER_PROMPTS = [
  'Summarize what changed vs baseline',
  'Which transactions breached SLA and why?',
  'Compare ramp-up vs sustained load',
  'Draft a short Slack update for stakeholders',
];

function renderInlineFormatted(text: string): React.ReactNode[] {
  const tokens = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return tokens.map((tok, i) => {
    if (tok.startsWith('**') && tok.endsWith('**') && tok.length > 4) {
      return (
        <strong key={i} className="font-semibold text-[#F9FAFB]">
          {tok.slice(2, -2)}
        </strong>
      );
    }
    if (tok.startsWith('`') && tok.endsWith('`') && tok.length > 2) {
      return (
        <code
          key={i}
          className="rounded bg-[#1F2937]/80 px-1 py-0.5 font-mono text-[10.5px] text-[#22D3EE]"
        >
          {tok.slice(1, -1)}
        </code>
      );
    }
    return <React.Fragment key={i}>{tok}</React.Fragment>;
  });
}

function FormattedAnswer({ text }: { text: string }) {
  const lines = text.split(/\r?\n/);
  const blocks: React.ReactNode[] = [];
  let bullets: string[] = [];

  const flushBullets = (key: string) => {
    if (bullets.length === 0) return;
    blocks.push(
      <ul key={key} className="my-1.5 list-disc space-y-1 pl-4 text-xs text-[#D1D5DB]">
        {bullets.map((b, idx) => (
          <li key={idx} className="leading-relaxed">
            {renderInlineFormatted(b)}
          </li>
        ))}
      </ul>
    );
    bullets = [];
  };

  lines.forEach((raw, idx) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      flushBullets(`b-${idx}`);
      return;
    }
    if (/^[-*•]\s+/.test(trimmed)) {
      bullets.push(trimmed.replace(/^[-*•]\s+/, ''));
      return;
    }
    flushBullets(`b-${idx}`);
    blocks.push(
      <p key={`p-${idx}`} className="my-1 text-xs leading-relaxed text-[#D1D5DB]">
        {renderInlineFormatted(trimmed)}
      </p>
    );
  });
  flushBullets('b-end');

  return <div>{blocks}</div>;
}

export const AiChatDrawer: React.FC<AiChatDrawerProps> = ({
  isOpen,
  onClose,
  run,
  baselineRuns,
  selectedApp,
  isAdmin,
}) => {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [expandedSql, setExpandedSql] = useState<Record<string, boolean>>({});
  const scrollRef = useRef<HTMLDivElement>(null);

  const shortRunId = run.id.replace(/^vault-[a-z0-9_]+-/i, '');
  const baseTag = baselineRuns.length > 0 ? `vs #${baselineRuns[0].id.replace(/^vault-[a-z0-9_]+-/i, '')}` : 'No baseline';

  const activeContext = useMemo(() => {
    const det = synthesizeExecutiveSummary(run, baselineRuns[0] || null, selectedApp, baselineRuns.slice(1, 4));
    const rtEnabled = run.sla.rtEnabled !== false;
    const errEnabled = run.sla.errorEnabled !== false;
    return {
      runId: run.id,
      rawRunId: shortRunId,
      runName: run.name,
      environment: run.environment,
      scope: selectedApp,
      overallStatus: det.overallStatus,
      apdex: { score: det.apdex.score, rating: det.apdex.rating },
      loadPhases: det.loadPhases.durationDesc,
      summary: {
        peakVUs: run.summary.peakVUs,
        totalRequests: run.summary.totalRequests,
        avgThroughputRps: run.summary.avgThroughputRps,
        p90Ms: run.summary.p90ResponseTimeMs ?? null,
        p95Ms: run.summary.p95ResponseTimeMs,
        errorRatePct: run.summary.errorRatePct,
        slaP95Ms: run.sla.p95Ms,
        slaErrorPct: run.sla.errorRatePct,
      },
      baselines: baselineRuns.slice(0, 4).map((b) => ({
        runId: b.id,
        p95Ms: b.summary.p95ResponseTimeMs,
        tps: b.summary.avgThroughputRps,
        errorRatePct: b.summary.errorRatePct,
      })),
      scenarios: (run.scenarios || []).slice(0, 15).map((s) => ({
        app: s.appName,
        scenario: s.scenario,
        samples: s.samples,
        p95Ms: Math.round(s.p95),
        tps: Number(s.throughput.toFixed(2)),
        errorPct: Number(s.errorPct.toFixed(2)),
      })),
      breachedTransactions: run.endpoints
        .filter((e) => (rtEnabled && e.p95 > (e.slaP95Ms || run.sla.p95Ms)) || (errEnabled && e.errorPct > run.sla.errorRatePct))
        .slice(0, 15)
        .map((e) => ({
          endpoint: e.endpoint,
          p95Ms: Math.round(e.p95),
          slaMs: e.slaP95Ms || run.sla.p95Ms,
          errorPct: Number(e.errorPct.toFixed(2)),
        })),
      topSlowestTransactions: [...run.endpoints]
        .sort((a, b) => b.p95 - a.p95)
        .slice(0, 10)
        .map((e) => ({
          endpoint: e.endpoint,
          samples: e.samples,
          p95Ms: Math.round(e.p95),
          tps: Number(e.throughput.toFixed(2)),
          errorPct: Number(e.errorPct.toFixed(2)),
        })),
      errors: (run.errorDetails || []).slice(0, 8).map((er) => ({
        code: er.responseCode,
        endpoint: er.endpoint,
        count: er.count,
        message: er.failureMessage || er.responseMessage,
      })),
    };
  }, [run, baselineRuns, selectedApp, shortRunId]);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages, sending]);

  if (!isOpen) return null;

  const sendMessage = async (textOverride?: string) => {
    const q = (textOverride ?? input).trim();
    if (!q || sending) return;
    if (!textOverride) setInput('');

    const userMsg: ChatMessage = {
      id: `u-${Date.now()}`,
      role: 'user',
      content: q,
    };
    const nextHistory = [...messages, userMsg];
    setMessages(nextHistory);
    setSending(true);

    try {
      const resp = await fetch('/api/ai-chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: q,
          history: messages.slice(-6).map((m) => ({ role: m.role, content: m.content })),
          context: activeContext,
        }),
      });
      const data = await resp.json();
      if (!resp.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${resp.status}`);
      }
      setMessages((prev) => [
        ...prev,
        {
          id: `a-${Date.now()}`,
          role: 'assistant',
          content: String(data.answer || ''),
          sqlUsed: data.sqlUsed || null,
          rowCount: Number(data.rowCount || 0),
          provider: data.provider || undefined,
        },
      ]);
    } catch (err) {
      setMessages((prev) => [
        ...prev,
        {
          id: `e-${Date.now()}`,
          role: 'assistant',
          content: err instanceof Error ? err.message : 'Failed to get AI response.',
          error: true,
        },
      ]);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/50 backdrop-blur-[1px]" role="dialog" aria-modal="true" aria-label="Ask Perf-Delta AI">
      <div className="flex h-full w-full max-w-md flex-col border-l border-[#1F2937] bg-[#111827] shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[#1F2937] px-4 py-3">
          <div className="flex items-center gap-2">
            <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#06B6D4]/15 text-[#22D3EE]">
              <Sparkles className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-xs font-semibold text-[#F9FAFB]">Ask Perf-Delta AI</h2>
              <p className="text-[10.5px] text-[#9CA3AF] truncate max-w-[260px]">
                #{shortRunId} · {selectedApp === 'ALL' ? 'Full Run' : selectedApp} · {baseTag}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1">
            {messages.length > 0 && (
              <button
                type="button"
                onClick={() => setMessages([])}
                className="rounded p-1.5 text-[#9CA3AF] hover:bg-[#1F2937] hover:text-[#F9FAFB]"
                title="Clear conversation"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="rounded p-1.5 text-[#9CA3AF] hover:bg-[#1F2937] hover:text-[#F9FAFB]"
              aria-label="Close AI chat"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Messages */}
        <div ref={scrollRef} className="flex-1 overflow-y-auto p-4 space-y-3">
          {messages.length === 0 ? (
            <div className="space-y-3 pt-2">
              <div className="rounded-lg border border-[#1F2937] bg-[#0B0F19] p-3 text-xs text-[#9CA3AF] leading-relaxed">
                Ask anything about <strong className="text-[#F9FAFB]">#{shortRunId}</strong>, its baseline deltas, SLA breaches, or historical runs in DuckDB.
              </div>
              <div className="space-y-1.5">
                <div className="text-[10.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                  Suggested Questions
                </div>
                {STARTER_PROMPTS.map((p) => (
                  <button
                    key={p}
                    type="button"
                    onClick={() => sendMessage(p)}
                    className="flex w-full items-center gap-2 rounded-lg border border-[#1F2937] bg-[#0B0F19] px-3 py-2 text-left text-xs text-[#D1D5DB] hover:border-[#06B6D4]/50 hover:text-[#22D3EE] transition-colors"
                  >
                    <MessageSquare className="h-3.5 w-3.5 shrink-0 text-[#06B6D4]" />
                    <span>{p}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            messages.map((m) => (
              <div
                key={m.id}
                className={`rounded-lg px-3 py-2.5 ${
                  m.role === 'user'
                    ? 'ml-8 border border-[#06B6D4]/40 bg-[#06B6D4]/10 text-xs text-[#F9FAFB]'
                    : m.error
                    ? 'mr-4 border border-[#EF4444]/40 bg-[#EF4444]/10 text-xs text-[#FCA5A5]'
                    : 'mr-4 border border-[#1F2937] bg-[#0B0F19]'
                }`}
              >
                {m.role === 'user' ? (
                  <p className="leading-relaxed">{m.content}</p>
                ) : (
                  <>
                    <FormattedAnswer text={m.content} />
                    {isAdmin && m.sqlUsed && (
                      <div className="mt-2 border-t border-[#1F2937] pt-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedSql((prev) => ({ ...prev, [m.id]: !prev[m.id] }))
                          }
                          className="inline-flex items-center gap-1 text-[10.5px] text-[#9CA3AF] hover:text-[#22D3EE]"
                        >
                          {expandedSql[m.id] ? (
                            <ChevronDown className="h-3 w-3" />
                          ) : (
                            <ChevronRight className="h-3 w-3" />
                          )}
                          <Database className="h-3 w-3 text-[#06B6D4]" />
                          DuckDB SQL ({m.rowCount ?? 0} rows)
                        </button>
                        {expandedSql[m.id] && (
                          <pre className="mt-1.5 overflow-x-auto rounded bg-[#111827] p-2 font-mono text-[10px] text-[#9CA3AF]">
                            {m.sqlUsed}
                          </pre>
                        )}
                      </div>
                    )}
                  </>
                )}
              </div>
            ))
          )}

          {sending && (
            <div className="mr-4 flex items-center gap-2 rounded-lg border border-[#1F2937] bg-[#0B0F19] px-3 py-2.5 text-xs text-[#9CA3AF]">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[#06B6D4]" />
              Analyzing telemetry &amp; DuckDB...
            </div>
          )}
        </div>

        {/* Input */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            sendMessage();
          }}
          className="border-t border-[#1F2937] p-3"
        >
          <div className="flex gap-2">
            <input
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Ask about latency, errors, baselines..."
              disabled={sending}
              className="flex-1 rounded-md border border-[#1F2937] bg-[#0B0F19] px-3 py-2 text-xs text-[#F9FAFB] placeholder-[#6B7280] focus:border-[#06B6D4] focus:outline-none"
            />
            <button
              type="submit"
              disabled={sending || !input.trim()}
              className="inline-flex items-center justify-center rounded-md bg-[#06B6D4] px-3 py-2 text-[#0B0F19] hover:bg-[#22D3EE] disabled:cursor-not-allowed disabled:opacity-45"
              aria-label="Send message"
            >
              <Send className="h-3.5 w-3.5" />
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
