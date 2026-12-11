import { useState } from "react";
import { XIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { HarnessForm, commandText, type HarnessInfo, type NewHarness } from "./harness-picker";

/**
 * The extension's settings surface: harness recipes from settings.json with
 * add / edit / delete / set-default, rendered in the webview. Every write
 * rides postMessage to the extension, which owns the file — this panel is a
 * view of the single source of truth, not a second store. The raw file stays
 * one click away for anything the form does not cover.
 */
export function HarnessSettings({ harnesses, defaultHarness, error, onClose, onAdd, onUpdate, onRemove, onMakeDefault, onOpenFile }: {
  harnesses: HarnessInfo[];
  defaultHarness?: string | undefined;
  error?: string | null | undefined;
  onClose: () => void;
  onAdd: (harness: NewHarness) => void;
  onUpdate: (id: string, harness: NewHarness) => void;
  onRemove: (id: string) => void;
  onMakeDefault: (id: string) => void;
  onOpenFile: () => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const editingHarness = editing ? harnesses.find((h) => h.id === editing) : undefined;

  return (
    <div className="mx-auto flex h-full w-full max-w-md flex-col gap-3 overflow-y-auto p-4" aria-label="Harness settings">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold">Harness settings</h2>
        <Button variant="ghost" size="sm" aria-label="Close settings" onClick={onClose}>
          <XIcon className="size-4" />
        </Button>
      </div>
      <p className="text-muted-foreground text-xs">
        Stored in settings.json — shared with the crow TUI. Edits apply to the next connection.
      </p>
      {error && <p role="alert" className="text-destructive text-xs">{error}</p>}
      <ul className="flex flex-col gap-1.5">
        {harnesses.map((h) => (
          <li key={h.id} className="border-border flex flex-col gap-1.5 rounded-md border px-2 py-1.5">
            <div className="flex items-center gap-2">
              <span className="flex min-w-0 flex-1 items-center gap-2 text-sm font-medium">
                <span className="truncate">{h.label}</span>
                {h.id === defaultHarness && <span className="bg-secondary text-secondary-foreground rounded px-1.5 text-[10px]">default</span>}
              </span>
              <Button variant="ghost" size="sm" className="text-muted-foreground text-xs" onClick={() => { setAdding(false); setEditing(editing === h.id ? null : h.id); }}>
                Edit
              </Button>
              {h.id !== defaultHarness && (
                <Button variant="ghost" size="sm" className="text-muted-foreground text-xs" onClick={() => onMakeDefault(h.id)}>
                  Set default
                </Button>
              )}
              {confirming === h.id ? (
                <Button variant="destructive" size="sm" className="text-xs" onClick={() => { setConfirming(null); if (editing === h.id) setEditing(null); onRemove(h.id); }}>
                  Confirm delete
                </Button>
              ) : (
                <Button variant="ghost" size="sm" className="text-destructive text-xs" onClick={() => setConfirming(h.id)}>
                  Delete
                </Button>
              )}
            </div>
            <span className="text-muted-foreground block truncate font-mono text-xs">{commandText(h)}</span>
            {editing === h.id && editingHarness && (
              <HarnessForm
                initial={{ id: h.id, label: h.label, command: h.command, args: h.args, env: h.env }}
                submitLabel="Save"
                idLocked
                onSubmit={(harness) => { setEditing(null); onUpdate(h.id, harness); }}
                onCancel={() => setEditing(null)}
              />
            )}
          </li>
        ))}
        {harnesses.length === 0 && <li className="text-muted-foreground text-xs">No harnesses configured yet — add one below.</li>}
      </ul>
      {adding ? (
        <HarnessForm
          submitLabel="Add harness"
          onSubmit={(harness) => { setAdding(false); onAdd(harness); }}
          onCancel={() => setAdding(false)}
        />
      ) : (
        <Button variant="outline" size="sm" className="self-start" onClick={() => { setEditing(null); setAdding(true); }}>New harness</Button>
      )}
      <button type="button" className="text-muted-foreground self-start text-xs underline" onClick={onOpenFile}>
        Open settings.json
      </button>
    </div>
  );
}
