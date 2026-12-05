import { useAcpPrefill } from "@assistant-ui/acp";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { fmtTokens } from "@/lib/tokens";
import { cn } from "@/lib/utils";

const RING = 2 * Math.PI * 8;

/**
 * The prefill gauge: how fast a llama.cpp server is chewing through the
 * prompt, shown beside Send while it processes. Same pie-ring shape as the
 * context gauge, but it lives only for the prefill phase — the agent emits
 * `_prefill_progress` updates (a crow extension) and retires them with
 * `done` on the first generated token, at which point this renders nothing.
 *
 * The ring fills with `processed/total` (the server's overall progress,
 * prompt cache included); the tooltip's speed excludes the cache, since
 * cached tokens cost no compute: `(processed - cache) / timeMs`.
 */
export function PrefillGauge({ className }: { className?: string }) {
  const prefill = useAcpPrefill();
  if (!prefill || !(prefill.total > 0)) return null;
  const pct = Math.min(100, Math.round((prefill.processed / prefill.total) * 100));
  const work = prefill.processed - (prefill.cache ?? 0);
  const timeMs = prefill.timeMs ?? 0;
  const tokS = timeMs > 0 && work > 0 ? Math.round(work / (timeMs / 1000)) : null;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          data-testid="prefill-gauge"
          data-pct={pct}
          aria-label={`Prefill ${pct}%`}
          className={cn(
            "flex shrink-0 items-center gap-1.5 font-mono text-xs tabular-nums text-muted-foreground",
            className,
          )}
        >
          <svg viewBox="0 0 20 20" className="size-4" aria-hidden>
            <circle cx="10" cy="10" r="8" fill="none" stroke="currentColor" strokeWidth="3" className="opacity-25" />
            <circle
              cx="10"
              cy="10"
              r="8"
              fill="none"
              stroke="currentColor"
              strokeWidth="3"
              strokeLinecap="round"
              strokeDasharray={`${(pct / 100) * RING} ${RING}`}
              transform="rotate(-90 10 10)"
            />
          </svg>
          {pct}%
        </span>
      </TooltipTrigger>
      <TooltipContent side="top" align="end" className="max-w-64">
        <span>
          Prefill {fmtTokens(prefill.processed)} of {fmtTokens(prefill.total)}{" "}
          tokens{tokS !== null ? ` at ${tokS.toLocaleString()} tok/s` : ""}. The
          llama.cpp server is processing the prompt; generation starts when the
          ring completes.
        </span>
      </TooltipContent>
    </Tooltip>
  );
}
