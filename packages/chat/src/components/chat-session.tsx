import { useMemo, useState, type ComponentType, type ReactNode } from "react";
import { useAcpRuntime, useAcpConnectionState, type AcpMcpServer, type UseAcpRuntimeOptions } from "@assistant-ui/acp";
import { AssistantRuntimeProvider, useAssistantDataUI } from "@assistant-ui/react";
import { Thread, type ThreadComponents } from "@/components/assistant-ui/elements/thread.aui";
import { CollapseAwareReasoningGroup } from "@/components/collapse-aware-reasoning";
import { COMPACTION_DATA_UI } from "@/components/compaction-card";
import { AcpToolCard } from "@/components/tools/acp-tool-card";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useCollapseAllKey } from "@/lib/collapse-all";
import { chatAttachments } from "@/lib/chat-attachments";

const THREAD_COMPONENTS = {
  ToolFallback: AcpToolCard,
  ReasoningGroup: CollapseAwareReasoningGroup,
} satisfies ThreadComponents;

export function ChatThread({ composerStatus, autoFocus = true }: { composerStatus?: ComponentType | undefined; autoFocus?: boolean }) {
  const connection = useAcpConnectionState();
  // Compaction rides the thread as a named `data` part, which assistant-ui only
  // draws once a renderer is registered for that name.
  useAssistantDataUI(COMPACTION_DATA_UI);
  const components = useMemo<ThreadComponents>(
    () => (composerStatus ? { ...THREAD_COMPONENTS, ComposerStatus: composerStatus } : THREAD_COMPONENTS),
    [composerStatus],
  );
  // Connected without a session is a legitimate state (hosts may mint
  // lazily), so the composer must be usable before any sessionId exists.
  if (connection !== "connected") return <p role="status" className="text-muted-foreground p-4 text-sm">Opening chat session…</p>;
  return <Thread components={components} autoFocus={autoFocus} />;
}

export function ChatSession({
  url, cwd, mcpServers, protocol, restoreOnConnect = true, createOnConnect = false, children,
}: {
  url: string;
  cwd: string;
  mcpServers: readonly AcpMcpServer[];
  protocol?: UseAcpRuntimeOptions["protocol"];
  /** True restores the agent's latest session on connect (sidebar). */
  restoreOnConnect?: boolean;
  /** True mints a fresh session on connect so config options (model
   * selector) exist before the first prompt. Ignored when restoring. */
  createOnConnect?: boolean;
  children: (error: string | null) => ReactNode;
}) {
  useCollapseAllKey();
  const [error, setError] = useState<string | null>(null);
  const runtime = useAcpRuntime({
    url, cwd, mcpServers, protocol,
    clientInfo: { name: "crow-chat", version: "0.1.0" },
    restoreOnConnect,
    createOnConnect,
    adapters: { attachments: chatAttachments },
    unstable_enableMessageQueue: true,
    onError: (error) => {
      console.error("[acp]", error.message);
      setError(error.message);
    },
  });
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <TooltipProvider>{children(error)}</TooltipProvider>
    </AssistantRuntimeProvider>
  );
}
