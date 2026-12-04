export interface Citation {
  label: string;
  chunk_id: string;
  page?: number | null;
  page_number?: number | null;
  section_path?: string[];
  text_preview: string;
  is_two_hop?: boolean;
  added_reason?: string | null;
  is_ocr?: boolean;
  doc_name?: string | null;
  document_id?: string | null;
  score?: number | null;
}

export type PipelineStage =
  | "idle"
  | "routing"
  | "rewriting"
  | "retrieving"
  | "reranking"
  | "expanding"
  | "composing"
  | "done"
  | "error";

import { getApiUrl } from "./api";

export type StreamQueryError = Error & {
  code?: string;
  requestId?: string;
  httpStatus?: number;
};

function extractErrorDetails(obj: Record<string, unknown> | null | undefined): {
  message?: string;
  code?: string;
  requestId?: string;
} {
  if (!obj) return {};
  const errObj =
    obj.error && typeof obj.error === "object"
      ? (obj.error as Record<string, unknown>)
      : undefined;
  const detailObj =
    obj.detail && typeof obj.detail === "object"
      ? (obj.detail as Record<string, unknown>)
      : undefined;
  const detailErrObj =
    detailObj?.error && typeof detailObj.error === "object"
      ? (detailObj.error as Record<string, unknown>)
      : undefined;

  const message =
    (typeof obj.message === "string" && obj.message) ||
    (typeof errObj?.message === "string" && errObj.message) ||
    (typeof detailErrObj?.message === "string" && detailErrObj.message) ||
    (typeof detailObj?.message === "string" && detailObj.message) ||
    (typeof obj.detail === "string" && obj.detail) ||
    (typeof obj.error === "string" && obj.error) ||
    undefined;

  const code =
    (typeof obj.code === "string" && obj.code) ||
    (typeof errObj?.code === "string" && errObj.code) ||
    (typeof detailErrObj?.code === "string" && detailErrObj.code) ||
    undefined;

  const requestId =
    (typeof obj.request_id === "string" && obj.request_id) ||
    (typeof errObj?.request_id === "string" && errObj.request_id) ||
    (typeof detailErrObj?.request_id === "string" && detailErrObj.request_id) ||
    (typeof detailObj?.request_id === "string" && detailObj.request_id) ||
    undefined;

  return { message, code, requestId };
}

export interface StreamQueryOptions {
  apiUrl?: string;
  sessionId: string;
  query: string;
  mode?: "precision" | "fast" | string | null;
  authToken?: string | null;
  byokKey?: string | null;
  byokBaseUrl?: string | null;
  byokModel?: string | null;
  preferredProvider?: string | null;
  signal?: AbortSignal;
  onStageChange?: (stage: PipelineStage, message: string) => void;
  onToken?: (delta: string) => void;
  onCitations?: (citations: Citation[]) => void;
  onDone?: (data: {
    answer: string;
    question_id: string;
    provider?: string;
    model?: string;
    refused?: boolean;
    cached?: boolean;
    total_tokens?: number;
  }) => void;
  onError?: (error: StreamQueryError) => void;
}

const DEFAULT_API_URL = getApiUrl();

export async function streamQuery(options: StreamQueryOptions): Promise<void> {
  const {
    apiUrl = DEFAULT_API_URL,
    sessionId,
    query,
    mode,
    authToken,
    byokKey,
    byokBaseUrl,
    byokModel,
    preferredProvider,
    signal,
    onStageChange,
    onToken,
    onCitations,
    onDone,
    onError,
  } = options;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };

  if (authToken) {
    headers["Authorization"] = `Bearer ${authToken}`;
  }

  // BYOK headers are passed directly to API per hard constraints
  if (byokKey) {
    headers["X-BYOK-Key"] = byokKey;
  }
  if (byokBaseUrl) {
    headers["X-BYOK-Base-URL"] = byokBaseUrl;
  }
  if (byokModel) {
    headers["X-BYOK-Model"] = byokModel;
  }

  if (preferredProvider) {
    headers["X-Provider"] = preferredProvider;
  }

  const payload: Record<string, string | null> = {
    session_id: sessionId,
    query: query.trim(),
    provider: preferredProvider || null,
    preferred_provider: preferredProvider || null,
  };
  if (mode) {
    payload.mode = mode;
  }

  if (signal?.aborted) {
    onStageChange?.("idle", "Cancelled");
    return;
  }

  try {
    onStageChange?.("routing", "Analyzing question intent...");

    const response = await fetch(`${apiUrl.replace(/\/$/, "")}/v1/query`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal,
    });

    if (!response.ok) {
      const errorText = await response.text();
      let errorJson: Record<string, unknown> | null = null;
      try {
        errorJson = JSON.parse(errorText);
      } catch {
        errorJson = null;
      }
      const extracted = extractErrorDetails(errorJson);
      const msg = extracted.message || errorText || `HTTP ${response.status}`;
      const code = extracted.code;
      const reqId = extracted.requestId || response.headers.get("x-request-id") || undefined;

      const err = new Error(msg) as StreamQueryError;
      err.httpStatus = response.status;
      if (code) err.code = code;
      if (reqId) err.requestId = reqId;
      throw err;
    }

    if (!response.body) {
      throw new Error("No response stream returned from API");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let receivedTerminalEvent = false;

    const processEventBlock = (eventBlock: string): boolean => {
      if (!eventBlock.trim()) return false;

      let eventType = "message";
      let dataStr = "";

      const lines = eventBlock.split("\n");
      for (const line of lines) {
        if (line.startsWith("event: ")) {
          eventType = line.slice(7).trim();
        } else if (line.startsWith("data: ")) {
          dataStr = line.slice(6).trim();
        }
      }

      if (!dataStr) return false;

      let parsedData: Record<string, unknown> = {};
      try {
        parsedData = JSON.parse(dataStr) as Record<string, unknown>;
      } catch {
        parsedData = { raw: dataStr };
      }

      switch (eventType) {
        case "route": {
          const routeName = typeof parsedData.route === "string" ? parsedData.route.toUpperCase() : "LOOKUP";
          onStageChange?.("routing", `Routed as ${routeName}`);
          break;
        }
        case "rewrite": {
          const subs = Array.isArray(parsedData.sub_queries) ? parsedData.sub_queries : [];
          if (subs.length > 1) {
            onStageChange?.("rewriting", `Refining query into ${subs.length} search angles...`);
          }
          break;
        }
        case "retrieve": {
          const count = typeof parsedData.candidate_count === "number" ? parsedData.candidate_count : 0;
          onStageChange?.("retrieving", `Searching index (found ${count} candidates)...`);
          break;
        }
        case "rerank": {
          const topScore = typeof parsedData.top_score === "number" ? parsedData.top_score : 0;
          onStageChange?.("reranking", `Neural re-ranking candidates (top relevance: ${topScore})...`);
          break;
        }
        case "expand": {
          const twoHopCount = typeof parsedData.two_hop_count === "number" ? parsedData.two_hop_count : 0;
          if (twoHopCount > 0) {
            onStageChange?.("expanding", `Resolved ${twoHopCount} cross-reference definitions...`);
          }
          break;
        }
        case "token": {
          onStageChange?.("composing", "Composing verified answer...");
          if (typeof parsedData.delta === "string") {
            onToken?.(parsedData.delta);
          }
          break;
        }
        case "citations": {
          if (Array.isArray(parsedData.citations)) {
            onCitations?.(parsedData.citations as Citation[]);
          }
          break;
        }
        case "done": {
          receivedTerminalEvent = true;
          onStageChange?.("done", "Answer complete");
          const finalAnswer =
            typeof parsedData.answer === "string" && parsedData.answer
              ? parsedData.answer
              : typeof parsedData.summary === "string"
              ? parsedData.summary
              : "";
          onDone?.({
            answer: finalAnswer,
            question_id: typeof parsedData.question_id === "string" ? parsedData.question_id : "",
            provider: typeof parsedData.provider === "string" ? parsedData.provider : undefined,
            model: typeof parsedData.model === "string" ? parsedData.model : undefined,
            refused: typeof parsedData.refused === "boolean" ? parsedData.refused : undefined,
            cached: typeof parsedData.cached === "boolean" ? parsedData.cached : undefined,
            total_tokens: typeof parsedData.total_tokens === "number" ? parsedData.total_tokens : undefined,
          });
          break;
        }
        case "error": {
          receivedTerminalEvent = true;
          const extracted = extractErrorDetails(parsedData);
          const errorMsg = extracted.message || "Stream error";
          const err = new Error(errorMsg) as StreamQueryError;
          if (extracted.code) err.code = extracted.code;
          if (extracted.requestId) err.requestId = extracted.requestId;
          onStageChange?.("error", err.message);
          onError?.(err);
          return true;
        }
      }
      return false;
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        buffer = (buffer + decoder.decode()).replace(/\r\n/g, "\n");
        if (buffer.trim()) {
          for (const eventBlock of buffer.split("\n\n")) {
            if (processEventBlock(eventBlock)) return;
          }
        }
        break;
      }

      buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, "\n");
      const events = buffer.split("\n\n");
      buffer = events.pop() || "";

      for (const eventBlock of events) {
        if (processEventBlock(eventBlock)) return;
      }
    }

    if (!receivedTerminalEvent) {
      if (signal?.aborted) {
        onStageChange?.("idle", "Cancelled");
      } else {
        onStageChange?.("error", "Connection closed before answer completed");
        onError?.(new Error("Connection closed before answer completed. Please try again."));
      }
    }
  } catch (error: unknown) {
    if (signal?.aborted) {
      onStageChange?.("idle", "Cancelled");
      return;
    }
    const err = error instanceof Error ? error : new Error(String(error));
    onStageChange?.("error", err.message);
    onError?.(err);
  }
}
