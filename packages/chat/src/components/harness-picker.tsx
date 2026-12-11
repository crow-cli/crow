import { useState, type FormEvent, type ReactNode } from "react";
import { Button } from "@/components/ui/button";

/** A harness recipe as settings.json defines it (mirrors the extension's
 * HarnessEntry; the webview only needs the display + launch fields). */
export type HarnessInfo = {
  id: string;
  label: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  endpoint?: string;
  protocol: 1 | 2;
};

export type NewHarness = { id: string; label: string; command: string; args: string[]; env: Record<string, string> };

export const commandText = (h: HarnessInfo) =>
  h.endpoint ? h.endpoint : [h.command, ...h.args].join(" ");

/**
 * The shared recipe form (picker create, settings add/edit). The payload is
 * what the extension writes to settings.json, so the parsing contract lives
 * here: whitespace command split, KEY=VALUE env lines.
 */
export function HarnessForm({ initial, submitLabel, idLocked = false, onSubmit, onCancel, children }: {
  initial?: NewHarness | undefined;
  submitLabel: string;
  idLocked?: boolean;
  onSubmit: (harness: NewHarness) => void;
  onCancel: () => void;
  children?: ReactNode;
}) {
  const [id, setId] = useState(initial?.id ?? "");
  const [label, setLabel] = useState(initial?.label ?? "");
  const [command, setCommand] = useState(initial ? [initial.command, ...initial.args].join(" ") : "");
  const [envText, setEnvText] = useState(initial ? Object.entries(initial.env).map(([k, v]) => `${k}=${v}`).join("\n") : "");
  const [formError, setFormError] = useState<string | null>(null);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const tokens = command.trim().split(/\s+/).filter(Boolean);
    if (!id.trim()) return setFormError("An id is required.");
    if (tokens.length === 0) return setFormError("A command is required.");
    const env: Record<string, string> = {};
    for (const line of envText.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) return setFormError(`Env lines must be KEY=VALUE: ${trimmed}`);
      env[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
    }
    setFormError(null);
    onSubmit({ id: id.trim(), label: label.trim() || id.trim(), command: tokens[0]!, args: tokens.slice(1), env });
  };

  const field = "border-input bg-background w-full rounded-md border px-2 py-1 text-sm";
  return (
    <form onSubmit={submit} className="border-border flex flex-col gap-2 rounded-md border p-3">
      {formError && <p role="alert" className="text-destructive text-xs">{formError}</p>}
      <label className="flex flex-col gap-1 text-xs font-medium">
        Id
        <input className={field} value={id} onChange={(e) => setId(e.target.value)} placeholder="my-harness" autoFocus={!idLocked} disabled={idLocked} />
      </label>
      <label className="flex flex-col gap-1 text-xs font-medium">
        Label <span className="text-muted-foreground font-normal">(optional)</span>
        <input className={field} value={label} onChange={(e) => setLabel(e.target.value)} placeholder="My harness" />
      </label>
      <label className="flex flex-col gap-1 text-xs font-medium">
        Command <span className="text-muted-foreground font-normal">(whitespace-separated args)</span>
        <input className={`${field} font-mono`} value={command} onChange={(e) => setCommand(e.target.value)} placeholder="crow-cli acp2 --model my-model" />
      </label>
      <label className="flex flex-col gap-1 text-xs font-medium">
        Env <span className="text-muted-foreground font-normal">(optional, KEY=VALUE per line)</span>
        <textarea className={`${field} font-mono`} rows={2} value={envText} onChange={(e) => setEnvText(e.target.value)} />
      </label>
      {children}
      <div className="flex gap-2">
        <Button type="submit" size="sm">{submitLabel}</Button>
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
}

/**
 * The harness-first gate: a fresh chat pane picks (or creates) the harness it
 * will spawn BEFORE any ACP connection exists. Writes ride postMessage to the
 * extension, which owns settings.json — the single source of truth.
 */
export function HarnessPicker({ harnesses, defaultHarness, error, onSelect, onAdd, onMakeDefault, onOpenSettings }: {
  harnesses: HarnessInfo[];
  defaultHarness?: string | undefined;
  error?: string | null | undefined;
  onSelect: (id: string) => void;
  onAdd: (harness: NewHarness, makeDefault: boolean) => void;
  onMakeDefault: (id: string) => void;
  onOpenSettings: () => void;
}) {
  const [creating, setCreating] = useState(false);
  const [makeDefault, setMakeDefault] = useState(false);

  return (
    <div className="mx-auto flex h-full w-full max-w-md flex-col gap-3 overflow-y-auto p-4" aria-label="Choose a harness">
      <h2 className="text-sm font-semibold">Start a chat</h2>
      <p className="text-muted-foreground text-xs">Pick the harness this pane will run. Harnesses come from settings.json.</p>
      {error && <p role="alert" className="text-destructive text-xs">{error}</p>}
      <ul className="flex flex-col gap-1.5">
        {harnesses.map((h) => (
          <li key={h.id} className="border-border flex items-center gap-2 rounded-md border px-2 py-1.5">
            <button type="button" className="min-w-0 flex-1 text-left" onClick={() => onSelect(h.id)}>
              <span className="flex items-center gap-2 text-sm font-medium">
                {h.label}
                {h.id === defaultHarness && <span className="bg-secondary text-secondary-foreground rounded px-1.5 text-[10px]">default</span>}
              </span>
              <span className="text-muted-foreground block truncate font-mono text-xs">{commandText(h)}</span>
            </button>
            {h.id !== defaultHarness && (
              <Button variant="ghost" size="sm" className="text-muted-foreground text-xs" onClick={() => onMakeDefault(h.id)}>
                Set default
              </Button>
            )}
          </li>
        ))}
        {harnesses.length === 0 && <li className="text-muted-foreground text-xs">No harnesses configured yet — create one below.</li>}
      </ul>
      {creating ? (
        <HarnessForm
          submitLabel="Create & launch"
          onSubmit={(harness) => onAdd(harness, makeDefault)}
          onCancel={() => setCreating(false)}
        >
          <label className="flex items-center gap-2 text-xs">
            <input type="checkbox" checked={makeDefault} onChange={(e) => setMakeDefault(e.target.checked)} />
            Set as default harness
          </label>
        </HarnessForm>
      ) : (
        <Button variant="outline" size="sm" className="self-start" onClick={() => setCreating(true)}>New harness</Button>
      )}
      <button type="button" className="text-muted-foreground self-start text-xs underline" onClick={onOpenSettings}>
        Harness settings
      </button>
    </div>
  );
}
