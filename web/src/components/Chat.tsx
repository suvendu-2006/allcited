"use client";

import React, { useState, useRef, useEffect, useCallback } from "react";
import { useRouter } from "next/navigation";
import { useAuth, useUser } from "@clerk/nextjs";
import { Citation, PipelineStage, StreamQueryError, streamQuery } from "@/lib/sse";
import { ChatMessage, Message } from "./Message";
import { Composer } from "./Composer";
import { Upload } from "./Upload";
import { EmptyState } from "./EmptyState";
import { ErrorState } from "./ErrorState";
import { checkRateLimit, recordFreeQuery, RateLimitState } from "@/lib/rateLimit";
import { RateLimitBanner } from "./RateLimitBanner";
import { motion, useReducedMotion } from "framer-motion";
import { AlertCircle, X } from "lucide-react";
import { getApiUrl } from "@/lib/api";

interface ChatProps {
  apiUrl?: string;
  sessionId?: string | null;
  documentName?: string | null;
  byokKey?: string | null;
  byokBaseUrl?: string | null;
  byokModel?: string | null;
  preferredProvider?: string | null;
  isPro?: boolean;
  onCitationClick?: (citation: Citation, allCitations?: Citation[]) => void;
  onUploadSuccess?: (data: {
    sessionId: string;
    filename: string;
    chunkCount: number;
    pageCount: number;
  }) => void;
  onOpenSettings?: () => void;
  isGuest?: boolean;
  isShelfMode?: boolean;
  initialShelfQuery?: string | null;
  onClearInitialShelfQuery?: () => void;
}

// Rotating status indicators
const SEARCHING_VARIANTS = [
  "reading the shelves…",
  "flipping pages…",
  "hunting for citations…",
];

function classifyStreamErrorCode(
  rawCode?: string,
  message?: string,
  httpStatus?: number,
  isCustomOrPro?: boolean
): string {
  if (rawCode === "rate_limit_exceeded") {
    return !isCustomOrPro ? "free_tier_busy" : "generic";
  }
  if (rawCode === "session_not_found") {
    return "session_expired";
  }
  if (rawCode && rawCode !== "generic") {
    return rawCode;
  }
  if (httpStatus === 402) {
    return "plan_limit_reached";
  }
  if (httpStatus === 429 && !isCustomOrPro) {
    return "free_tier_busy";
  }
  if (httpStatus === 404 && !isCustomOrPro) {
    return "session_expired";
  }

  const errStr = (message || "").toLowerCase();
  if (
    !isCustomOrPro &&
    (errStr.includes("swamped") ||
      errStr.includes("rate limit") ||
      errStr.includes("http 429") ||
      errStr.includes("status 429"))
  ) {
    return "free_tier_busy";
  }
  if (
    !isCustomOrPro &&
    (errStr.includes("session expired") ||
      errStr.includes("session not found") ||
      errStr.includes("http 404") ||
      errStr.includes("status 404"))
  ) {
    return "session_expired";
  }
  if (
    errStr.includes("pro feature") ||
    errStr.includes("precision mode") ||
    errStr.includes("plan_limit") ||
    errStr.includes("http 402") ||
    errStr.includes("status 402")
  ) {
    return "plan_limit_reached";
  }
  return rawCode || "generic";
}

export function Chat({
  apiUrl,
  sessionId,
  documentName,
  byokKey,
  byokBaseUrl,
  byokModel,
  preferredProvider,
  isPro,
  onCitationClick,
  onUploadSuccess,
  onOpenSettings,
  isGuest,
  isShelfMode = false,
  initialShelfQuery,
  onClearInitialShelfQuery,
}: ChatProps) {
  const router = useRouter();
  const effectiveApiUrl = apiUrl || getApiUrl();
  const { getToken, isSignedIn, isLoaded: isAuthLoaded } = useAuth();
  const { user, isLoaded: isUserLoaded } = useUser();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [isGenerating, setIsGenerating] = useState(false);
  const [isPrecisionMode, setIsPrecisionMode] = useState(false);
  const [isProUser, setIsProUser] = useState<boolean>(Boolean(isPro));
  const [docPromptWarning, setDocPromptWarning] = useState<string | null>(null);
  const [streamError, setStreamError] = useState<{
    code?: string;
    message?: string;
    requestId?: string;
  } | null>(null);

  const abortControllerRef = useRef<AbortController | null>(null);
  const isGeneratingRef = useRef(false);
  const msgSeqRef = useRef(0);
  const activeAssistantIdRef = useRef<string | null>(null);
  const getTokenRef = useRef(getToken);
  getTokenRef.current = getToken;
  const scrollEndRef = useRef<HTMLDivElement>(null);
  const messagesViewportRef = useRef<HTMLDivElement>(null);
  const isNearBottomRef = useRef(true);
  const searchVariantIdx = useRef(0);
  const shouldReduceMotion = useReducedMotion();

  // Pro status detection (via prop, Clerk publicMetadata, or Stripe subscription endpoint)
  useEffect(() => {
    if (isPro) {
      setIsProUser(true);
      return;
    }
    if (!isAuthLoaded) return;
    if (!isSignedIn) {
      setIsProUser(false);
      return;
    }
    if (!isUserLoaded) return;

    const metaPlan = user?.publicMetadata?.plan as string | undefined;
    if (metaPlan === "pro") {
      setIsProUser(true);
      return;
    }

    const controller = new AbortController();
    let cancelled = false;

    getTokenRef
      .current()
      .then((token) => {
        if (cancelled) return null;
        if (!token) {
          setIsProUser(false);
          return null;
        }
        return fetch(`${effectiveApiUrl}/v1/stripe/subscription`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: controller.signal,
        });
      })
      .then((res) => (res && res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled) return;
        setIsProUser(data?.plan === "pro");
      })
      .catch(() => {
        if (!cancelled && !controller.signal.aborted) {
          setIsProUser(false);
        }
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [isPro, user, isSignedIn, isAuthLoaded, isUserLoaded, effectiveApiUrl]);

  // Auto-disable Precision Mode if Pro/BYOK access is no longer active
  useEffect(() => {
    if (!isProUser && !byokKey && isPrecisionMode) {
      setIsPrecisionMode(false);
    }
  }, [isProUser, byokKey, isPrecisionMode]);

  // Rate Limiter: Free tier is limited to 10 queries / hour (BYOK and paying Pro users are exempt)
  const isRateLimitExempt = Boolean(byokKey || preferredProvider === "ollama" || isProUser);
  const [rateLimitState, setRateLimitState] = useState<RateLimitState>(() =>
    checkRateLimit(isRateLimitExempt)
  );

  useEffect(() => {
    setRateLimitState(checkRateLimit(isRateLimitExempt));
  }, [isRateLimitExempt]);

  // Synchronize rate limit status across multiple browser tabs
  useEffect(() => {
    const handleStorage = (e: StorageEvent) => {
      if (e.key === "allcited_free_queries") {
        setRateLimitState(checkRateLimit(isRateLimitExempt));
      }
    };
    window.addEventListener("storage", handleStorage);
    return () => window.removeEventListener("storage", handleStorage);
  }, [isRateLimitExempt]);

  // Handle initial shelf query passed from /?shelf_query=...
  useEffect(() => {
    if (initialShelfQuery && initialShelfQuery.trim()) {
      handleSend(initialShelfQuery.trim());
      onClearInitialShelfQuery?.();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialShelfQuery]);

  const handleScroll = () => {
    const el = messagesViewportRef.current;
    if (!el) return;
    const threshold = 120;
    const isBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= threshold;
    isNearBottomRef.current = isBottom;
  };

  // Auto-scroll to bottom on incoming message updates: smooth only when user is already at bottom
  const scrollToBottom = useCallback(() => {
    if (isNearBottomRef.current) {
      scrollEndRef.current?.scrollIntoView({ behavior: shouldReduceMotion ? "auto" : "smooth" });
    }
  }, [shouldReduceMotion]);

  useEffect(() => {
    scrollToBottom();
  }, [messages, scrollToBottom]);

  const getStageHumanCopy = (stage: PipelineStage, originalMsg?: string): string => {
    if (stage === "rewriting" || stage === "retrieving") {
      const copy = SEARCHING_VARIANTS[searchVariantIdx.current % SEARCHING_VARIANTS.length];
      return copy;
    }
    if (stage === "reranking") {
      return "re-reading the 25 best passages…";
    }
    if (stage === "composing") {
      return "writing it down…";
    }
    return originalMsg || stage;
  };

  const getOptionalAuthToken = async (): Promise<string | null> => {
    if (!isSignedIn) return null;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        getTokenRef.current().catch(() => null),
        new Promise<null>((resolve) => {
          timeoutId = setTimeout(() => resolve(null), 3000);
        }),
      ]);
    } finally {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }
    }
  };

  const handleSend = async (
    overrideQuery?: string,
    options?: { forceStandardMode?: boolean; isRetry?: boolean }
  ) => {
    const forceStandardMode = Boolean(options?.forceStandardMode);
    const isRetry = Boolean(options?.isRetry);
    const queryText = overrideQuery ?? "";
    if (!queryText.trim()) return;
    if (isGeneratingRef.current) return;
    if (!sessionId && !isShelfMode) {
      setDocPromptWarning("Drop or select a document first.");
      return;
    }
    setDocPromptWarning(null);

    // Check rate limit for free tier (exempt for BYOK, local Ollama, and Pro subscribers).
    // Allow explicit retries (e.g., retrying a 402 Precision rejection in Standard mode) even after query #10.
    if (!isRateLimitExempt && !isRetry) {
      const current = checkRateLimit(false);
      if (current.isRateLimited) {
        setRateLimitState(current);
        return;
      }
    }

    setStreamError(null);
    searchVariantIdx.current = (searchVariantIdx.current + 1) % SEARCHING_VARIANTS.length;

    // Record question in free tier history if not exempt and not a retry
    if (!isRateLimitExempt && !isRetry) {
      const updated = recordFreeQuery(false);
      setRateLimitState(updated);
    }

    const userMessageId = `msg_${Date.now()}_${++msgSeqRef.current}`;
    const assistantMessageId = `msg_${Date.now()}_${++msgSeqRef.current}`;
    activeAssistantIdRef.current = assistantMessageId;

    // 2. Assistant placeholder with human rotating stage text
    const initialStageText = isShelfMode
      ? "searching across your shelf…"
      : SEARCHING_VARIANTS[searchVariantIdx.current % SEARCHING_VARIANTS.length];
    const assistantMsg: ChatMessage = {
      id: assistantMessageId,
      role: "assistant",
      content: "",
      stage: "retrieving",
      stageMessage: initialStageText,
    };

    if (isRetry) {
      setMessages((prev) => {
        const cleaned = [...prev];
        while (cleaned.length > 0) {
          const last = cleaned[cleaned.length - 1];
          if (
            last.role === "assistant" &&
            (last.stage === "error" || !last.content.trim())
          ) {
            cleaned.pop();
          } else {
            break;
          }
        }
        return [...cleaned, assistantMsg];
      });
    } else {
      const userMsg: ChatMessage = {
        id: userMessageId,
        role: "user",
        content: queryText,
      };
      setMessages((prev) => [...prev, userMsg, assistantMsg]);
    }

    isGeneratingRef.current = true;
    setIsGenerating(true);

    const controller = new AbortController();
    abortControllerRef.current = controller;

    const finalizeFailure = (errObj: unknown, fallbackMsg: string) => {
      if (controller.signal.aborted) return;
      const customErr = errObj as StreamQueryError | undefined;
      const msg = customErr instanceof Error ? customErr.message : String(errObj);
      const code = classifyStreamErrorCode(
        customErr?.code,
        msg,
        customErr?.httpStatus,
        isRateLimitExempt
      );
      if (code === "plan_limit_reached") {
        setIsPrecisionMode(false);
      }
      setStreamError({
        code,
        message: msg || fallbackMsg,
        requestId: customErr?.requestId || `req_${Math.random().toString(36).slice(2, 10)}`,
      });
      setMessages((prev) =>
        prev
          .filter((m) => m.id !== assistantMessageId || m.content.trim().length > 0)
          .map((m) =>
            m.id === assistantMessageId
              ? { ...m, stage: "error", stageMessage: undefined }
              : m
          )
      );
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
        activeAssistantIdRef.current = null;
        isGeneratingRef.current = false;
        setIsGenerating(false);
      }
    };

    const finalizeAssistantStageAndClearActive = () => {
      setMessages((prev) =>
        prev
          .filter(
            (m) =>
              m.id !== assistantMessageId ||
              m.content.trim().length > 0 ||
              m.stage === "done" ||
              m.stage === "error" ||
              m.stage === "idle"
          )
          .map((m) =>
            m.id === assistantMessageId &&
            m.stage !== "done" &&
            m.stage !== "error" &&
            m.stage !== "idle"
              ? {
                  ...m,
                  stage: controller.signal.aborted ? "idle" : "error",
                  stageMessage: undefined,
                }
              : m
          )
      );
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
        activeAssistantIdRef.current = null;
        isGeneratingRef.current = false;
        setIsGenerating(false);
      }
    };

    // 3. Handle Shelf Query mode (POST /v1/library/query across all saved docs)
    if (isShelfMode) {
      try {
        let authToken = await getOptionalAuthToken();
        if (controller.signal.aborted) return;
        if (!authToken && typeof window !== "undefined") {
          authToken = localStorage.getItem("allcited_auth_token");
        }

        if (!authToken) {
          setStreamError({
            code: "unauthorized",
            message: "Please sign in to search across your shelf documents.",
          });
          setMessages((prev) =>
            prev.filter((m) => m.id !== assistantMessageId || m.content.trim().length > 0)
          );
          return;
        }

        const res = await fetch(`${effectiveApiUrl}/v1/library/query`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${authToken}`,
          },
          body: JSON.stringify({
            query: queryText,
            top_k: 5,
            provider: preferredProvider || undefined,
          }),
          signal: controller.signal,
        });

        if (!res.ok) {
          const errData = await res.json().catch(() => null);
          const errMsg =
            errData?.detail?.error?.message ||
            errData?.error?.message ||
            (typeof errData?.detail === "string" ? errData.detail : null) ||
            `Shelf query failed (${res.status})`;
          const errCode =
            errData?.detail?.error?.code ||
            errData?.error?.code ||
            undefined;
          const reqId =
            errData?.detail?.error?.request_id ||
            errData?.error?.request_id ||
            res.headers.get("x-request-id") ||
            undefined;
          const err = new Error(errMsg) as StreamQueryError;
          err.httpStatus = res.status;
          if (errCode) err.code = errCode;
          if (reqId) err.requestId = reqId;
          throw err;
        }

        const data = await res.json();
        const answer = data.answer || "No relevant documents found in your library.";
        const citations: Citation[] = data.citations || [];

        setMessages((prev) =>
          prev.map((msg) =>
            msg.id === assistantMessageId
              ? {
                  ...msg,
                  content: answer,
                  citations,
                  stage: "done",
                  stageMessage: undefined,
                }
              : msg
          )
        );
      } catch (err: unknown) {
        if (err instanceof Error && err.name === "AbortError") {
          setMessages((prev) =>
            prev
              .filter((m) => m.id !== assistantMessageId || m.content.trim().length > 0)
              .map((m) =>
                m.id === assistantMessageId
                  ? { ...m, stage: "idle", stageMessage: undefined }
                  : m
              )
          );
          return;
        }
        finalizeFailure(err, "Failed to search shelf.");
      } finally {
        finalizeAssistantStageAndClearActive();
      }
      return;
    }

    if (!sessionId) {
      setDocPromptWarning("Drop or select a document first.");
      finalizeAssistantStageAndClearActive();
      return;
    }

    try {
      const authToken = await getOptionalAuthToken();
      if (controller.signal.aborted) return;
      await streamQuery({
        apiUrl: effectiveApiUrl,
        sessionId,
        query: queryText,
        mode: !forceStandardMode && isPrecisionMode ? "precision" : undefined,
        authToken,
        byokKey,
        byokBaseUrl,
        byokModel,
        preferredProvider,
        signal: controller.signal,
        onStageChange: (stage: PipelineStage, message: string) => {
          if (stage === "idle") {
            setMessages((prev) =>
              prev
                .filter((m) => m.id !== assistantMessageId || m.content.trim().length > 0)
                .map((m) =>
                  m.id === assistantMessageId
                    ? { ...m, stage: "idle", stageMessage: undefined }
                    : m
                )
            );
            return;
          }
          const humanStageText = getStageHumanCopy(stage, message);
          setMessages((prev) =>
            prev.map((msg) =>
              msg.id === assistantMessageId
                ? { ...msg, stage, stageMessage: humanStageText }
                : msg
            )
          );
        },
        onToken: (delta: string) => {
          setMessages((prev) =>
            prev.map((msg) =>
              msg.id === assistantMessageId
                ? { ...msg, content: msg.content + delta }
                : msg
            )
          );
        },
        onCitations: (citations: Citation[]) => {
          setMessages((prev) =>
            prev.map((msg) =>
              msg.id === assistantMessageId
                ? { ...msg, citations }
                : msg
            )
          );
        },
        onDone: (doneData) => {
          if (controller.signal.aborted) return;
          setMessages((prev) =>
            prev.map((msg) =>
              msg.id === assistantMessageId
                ? {
                    ...msg,
                    content: doneData.answer || msg.content,
                    stage: "done",
                    refused: doneData.refused,
                    cached: doneData.cached,
                    provider: doneData.provider,
                    model: doneData.model,
                    totalTokens: doneData.total_tokens,
                    questionId: doneData.question_id,
                  }
                : msg
            )
          );
          if (abortControllerRef.current === controller) {
            abortControllerRef.current = null;
            activeAssistantIdRef.current = null;
            isGeneratingRef.current = false;
            setIsGenerating(false);
          }
        },
        onError: (err: StreamQueryError) => {
          finalizeFailure(err, "Failed to complete question stream");
        },
      });
    } catch (err: unknown) {
      finalizeFailure(err, "Failed to start question stream");
    } finally {
      finalizeAssistantStageAndClearActive();
    }
  };

  const handleTogglePrecision = (enabled: boolean) => {
    if (enabled && !isProUser && !byokKey) {
      setIsPrecisionMode(false);
      setDocPromptWarning(
        "Precision Mode requires Pro or your own API key in Settings — Standard mode is ready to use."
      );
      return;
    }
    setStreamError(null);
    if (enabled) {
      setDocPromptWarning(null);
    }
    setIsPrecisionMode(enabled);
  };

  const handleAbort = () => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    const activeId = activeAssistantIdRef.current;
    if (activeId) {
      setMessages((prev) =>
        prev
          .filter((m) => m.id !== activeId || m.content.trim().length > 0)
          .map((m) =>
            m.id === activeId ? { ...m, stage: "idle", stageMessage: undefined } : m
          )
      );
      activeAssistantIdRef.current = null;
    }
    isGeneratingRef.current = false;
    setIsGenerating(false);
  };

  return (
    <div className="flex flex-col h-full bg-bg-base">
      {/* Messages Viewport */}
      <div
        ref={messagesViewportRef}
        onScroll={handleScroll}
        className="flex-1 overflow-y-auto px-4 py-6"
      >
        <div className="max-w-[640px] w-full mx-auto">
          {messages.length === 0 ? (
            <motion.div
              initial={{ opacity: 0, y: shouldReduceMotion ? 0 : 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: shouldReduceMotion ? 0.08 : 0.24 }}
              className="my-auto"
            >
              {!sessionId && !isShelfMode && onUploadSuccess && (
                <div className="max-w-[640px] w-full mx-auto mb-6">
                  <Upload apiUrl={effectiveApiUrl} isPro={isProUser} onUploadSuccess={onUploadSuccess} />
                </div>
              )}
              <EmptyState
                onSelectSampleQuestion={(q) => handleSend(q)}
                isGuest={isGuest}
              />
            </motion.div>
          ) : (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              transition={{ duration: shouldReduceMotion ? 0.08 : 0.2 }}
              className="space-y-6"
            >
              {documentName && (
                <div className="flex items-center justify-between pb-3 border-b border-border/60 text-xs text-gray-warm">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="w-2 h-2 rounded-full bg-accent-primary flex-shrink-0" />
                    <span className="font-medium text-ink-primary truncate max-w-sm">
                      {documentName}
                    </span>
                  </div>
                  <span className="font-mono text-[11px] text-ink-ghost flex-shrink-0">
                    {isShelfMode ? "multi-document synthesis" : "grounded Q&A session"}
                  </span>
                </div>
              )}

              {messages.map((msg) => (
                <Message
                  key={msg.id}
                  message={msg}
                  onCitationClick={onCitationClick}
                />
              ))}

              {streamError && (
                <ErrorState
                  code={streamError.code}
                  message={streamError.message}
                  requestId={streamError.requestId}
                  onRetry={() => {
                    const lastUser = [...messages].reverse().find((m) => m.role === "user");
                    if (lastUser) {
                      handleSend(lastUser.content, {
                        forceStandardMode: streamError.code === "plan_limit_reached",
                        isRetry: true,
                      });
                    }
                  }}
                  onOpenSettings={onOpenSettings}
                  onOpenUpgrade={() => {
                    router.push("/pricing");
                  }}
                />
              )}
            </motion.div>
          )}
          <div ref={scrollEndRef} />
        </div>
      </div>

      {/* Composer Dock */}
      <div className="p-4 bg-bg-surface/90 backdrop-blur-md border-t border-border">
        <div className="max-w-[640px] w-full mx-auto">
          {docPromptWarning && (
            <div
              role="alert"
              className="mx-4 mb-3 px-3.5 py-2.5 rounded-interactive border border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300 text-xs flex items-center justify-between gap-2 shadow-xs animate-fade-in"
            >
              <div className="flex items-center gap-2">
                <AlertCircle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                <span className="font-mono">{docPromptWarning}</span>
              </div>
              <button
                type="button"
                onClick={() => setDocPromptWarning(null)}
                aria-label="Dismiss warning"
                className="text-amber-600 dark:text-amber-400 hover:opacity-75 p-0.5 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
          {!isRateLimitExempt && rateLimitState.isRateLimited && rateLimitState.resetAt && (
            <RateLimitBanner
              resetAt={rateLimitState.resetAt}
              onReset={() => setRateLimitState(checkRateLimit(isRateLimitExempt))}
              onOpenSettings={onOpenSettings}
            />
          )}
          <Composer
            onSend={(q) => handleSend(q)}
            onAbort={handleAbort}
            isGenerating={isGenerating}
            isPrecisionMode={isPrecisionMode}
            onTogglePrecision={isShelfMode ? undefined : handleTogglePrecision}
            isPro={isProUser || Boolean(byokKey)}
            disabled={(!sessionId && !isShelfMode) || (!isRateLimitExempt && rateLimitState.isRateLimited)}
            placeholder={
              !isRateLimitExempt && rateLimitState.isRateLimited
                ? "Free tier limit reached (10 questions / hour). Resets soon or use BYOK."
                : isShelfMode
                ? "Ask across everything on your shelf…"
                : undefined
            }
          />
        </div>
      </div>
    </div>
  );
}
