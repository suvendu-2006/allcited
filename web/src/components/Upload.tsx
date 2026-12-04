"use client";

import React, { useState, useRef, useEffect } from "react";
import { useAuth } from "@clerk/nextjs";
import { UploadCloud, CheckCircle2, AlertCircle, Link2, ArrowRight, X } from "lucide-react";
import { motion, useReducedMotion } from "framer-motion";
import { Button } from "./ui/button";
import { getApiUrl } from "@/lib/api";

interface UploadProps {
  apiUrl?: string;
  onUploadSuccess: (data: {
    sessionId: string;
    filename: string;
    chunkCount: number;
    pageCount: number;
  }) => void;
  className?: string;
  isPro?: boolean;
}

const FREE_MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB strict limit for standard/free tier
const PRO_MAX_FILE_SIZE_BYTES = 100 * 1024 * 1024; // 100 MB limit for Pro tier
const ALLOWED_EXTENSIONS = [".pdf", ".md", ".txt", ".docx", ".pptx", ".xlsx", ".xlsm", ".html", ".htm"];

const PROCESSING_STEPS = [
  "Reading document…",
  "Cutting into chunks…",
  "Building citation index…",
];
const UPLOAD_TIMEOUT_MS = 240000;
const URL_TIMEOUT_MS = 90000;
const UPLOAD_TIMEOUT_ERROR_MSG =
  "Upload timed out after 4 minutes waiting for the citation engine. Please check your connection and try again.";
const NETWORK_ERROR_MSG =
  "Could not reach the citation engine. If the cloud backend was sleeping, please wait a few seconds and try again.";

interface IngestErrorDetail {
  error?: {
    code?: string;
    message?: string;
  };
}

interface IngestErrorResponse {
  detail?: IngestErrorDetail;
  error?: {
    code?: string;
    message?: string;
  };
}

interface IngestSuccessResponse {
  session_id: string;
  filename?: string;
  chunk_count?: number;
  page_count?: number;
  title?: string;
}

class RetryableNetworkError extends Error {
  constructor() {
    super(NETWORK_ERROR_MSG);
    this.name = "RetryableNetworkError";
  }
}

const parseJsonSafely = <T,>(text: string): T | null => {
  if (!text || !text.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" ? (parsed as T) : null;
  } catch {
    return null;
  }
};

export function Upload({
  apiUrl = getApiUrl(),
  isPro = false,
  onUploadSuccess,
  className = "",
}: UploadProps) {
  const { getToken, isSignedIn } = useAuth();
  const shouldReduceMotion = useReducedMotion();
  const [isDragging, setIsDragging] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [statusLabel, setStatusLabel] = useState("Uploading document…");
  const [progressPercent, setProgressPercent] = useState(0);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successInfo, setSuccessInfo] = useState<{ count: number; filename: string } | null>(null);
  const [animatedCount, setAnimatedCount] = useState(0);

  const [isUrlMode, setIsUrlMode] = useState(false);
  const [urlInput, setUrlInput] = useState("");
  const [isSubmittingUrl, setIsSubmittingUrl] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const userCancelledRef = useRef(false);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      abortControllerRef.current?.abort();
    };
  }, []);

  // Rolling count-up animation on success
  useEffect(() => {
    if (successInfo) {
      let start = 0;
      const target = successInfo.count;
      const duration = 600;
      const stepTime = Math.max(Math.floor(duration / (target || 1)), 15);
      const timer = setInterval(() => {
        start += Math.ceil(target / 25);
        if (start >= target) {
          setAnimatedCount(target);
          clearInterval(timer);
        } else {
          setAnimatedCount(start);
        }
      }, stepTime);
      return () => clearInterval(timer);
    }
  }, [successInfo]);

  const getOptionalAuthToken = async (): Promise<string | null> => {
    if (!isSignedIn) return null;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        getToken().catch(() => null),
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

  const isAbortError = (err: unknown): boolean =>
    Boolean(
      err &&
        typeof err === "object" &&
        "name" in err &&
        (err as { name: unknown }).name === "AbortError"
    );

  const waitWithAbort = (ms: number, signal: AbortSignal): Promise<void> => {
    if (signal.aborted) {
      return Promise.reject(new DOMException("Aborted", "AbortError"));
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        reject(new DOMException("Aborted", "AbortError"));
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  };

  const fetchWithRetry = async (
    endpoint: string,
    init: RequestInit,
    timeoutMs: number
  ): Promise<Response> => {
    let lastNetworkErr: unknown = null;

    // Retry loop to handle Hugging Face Spaces cold start / container spin-up
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (userCancelledRef.current) {
        throw new DOMException("Aborted", "AbortError");
      }

      const controller = new AbortController();
      abortControllerRef.current = controller;
      let timedOut = false;
      const timeoutId = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);

      let res: Response;
      try {
        res = await fetch(endpoint, {
          ...init,
          signal: controller.signal,
        });
      } catch (fetchErr) {
        if (userCancelledRef.current) {
          throw fetchErr;
        }
        if (timedOut) {
          throw new Error(
            "Upload timed out waiting for the citation engine. Please check your connection and try again."
          );
        }
        if (isAbortError(fetchErr)) {
          throw fetchErr;
        }
        lastNetworkErr = fetchErr;
        if (attempt < 2) {
          await waitWithAbort(2500, controller.signal);
          continue;
        }
        throw lastNetworkErr;
      } finally {
        clearTimeout(timeoutId);
      }

      // If server responded with 502/503/504 (starting up), retry after short delay
      if ([502, 503, 504].includes(res.status) && attempt < 2) {
        await waitWithAbort(2500, controller.signal);
        continue;
      }
      return res;
    }

    throw lastNetworkErr || new Error("Failed to connect to the backend server.");
  };

  const uploadWithRetry = async (
    endpoint: string,
    formData: FormData,
    token: string | null,
    timeoutMs: number
  ): Promise<{ status: number; responseText: string }> => {
    let lastNetworkErr: unknown = null;

    // Retry loop to handle Hugging Face Spaces cold start / container spin-up
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (userCancelledRef.current || !isMountedRef.current) {
        throw new DOMException("Aborted", "AbortError");
      }

      if (isMountedRef.current) {
        setProgressPercent(5);
        setStatusLabel("Uploading document…");
      }

      const controller = new AbortController();
      abortControllerRef.current = controller;

      let processingInterval: ReturnType<typeof setInterval> | null = null;
      const clearProcessingInterval = () => {
        if (processingInterval !== null) {
          clearInterval(processingInterval);
          processingInterval = null;
        }
      };

      let res: { status: number; responseText: string };
      try {
        res = await new Promise<{ status: number; responseText: string }>(
          (resolve, reject) => {
            if (
              controller.signal.aborted ||
              userCancelledRef.current ||
              !isMountedRef.current
            ) {
              reject(new DOMException("Aborted", "AbortError"));
              return;
            }

            const xhr = new XMLHttpRequest();
            let settled = false;

            const cleanup = () => {
              clearProcessingInterval();
              controller.signal.removeEventListener("abort", onAbort);
            };

            const onAbort = () => {
              clearProcessingInterval();
              xhr.abort();
            };

            controller.signal.addEventListener("abort", onAbort, { once: true });

            xhr.open("POST", endpoint, true);
            xhr.timeout = timeoutMs;
            if (token) {
              xhr.setRequestHeader("Authorization", `Bearer ${token}`);
            }

            if (xhr.upload) {
              xhr.upload.onprogress = (e: ProgressEvent) => {
                if (settled || !isMountedRef.current || userCancelledRef.current) {
                  return;
                }
                if (e.lengthComputable && e.total > 0) {
                  const ratio = Math.min(Math.max(e.loaded / e.total, 0), 1);
                  setProgressPercent(Math.round(5 + ratio * 70));
                  setStatusLabel("Uploading document…");
                }
              };

              xhr.upload.onload = () => {
                if (settled || !isMountedRef.current || userCancelledRef.current) {
                  return;
                }
                clearProcessingInterval();
                setProgressPercent(80);
                let stepIdx = 0;
                setStatusLabel(PROCESSING_STEPS[stepIdx]);
                const processingStart = Date.now();
                let elapsedMs = 0;

                processingInterval = setInterval(() => {
                  if (settled || !isMountedRef.current || userCancelledRef.current) {
                    clearProcessingInterval();
                    return;
                  }
                  elapsedMs += 2000;
                  setProgressPercent((prev) => Math.min(prev + 2, 95));
                  if (elapsedMs >= 20000 || Date.now() - processingStart >= 20000) {
                    setStatusLabel("Still processing larger or scanned pages…");
                  } else {
                    stepIdx = (stepIdx + 1) % PROCESSING_STEPS.length;
                    setStatusLabel(PROCESSING_STEPS[stepIdx]);
                  }
                }, 2000);
              };
            }

            xhr.onload = () => {
              if (settled) return;
              settled = true;
              cleanup();
              if (xhr.status === 0) {
                if (
                  userCancelledRef.current ||
                  !isMountedRef.current ||
                  controller.signal.aborted
                ) {
                  reject(new DOMException("Aborted", "AbortError"));
                } else {
                  reject(new RetryableNetworkError());
                }
                return;
              }
              resolve({
                status: xhr.status,
                responseText: xhr.responseText ?? "",
              });
            };

            xhr.onerror = () => {
              if (settled) return;
              settled = true;
              cleanup();
              if (
                userCancelledRef.current ||
                !isMountedRef.current ||
                controller.signal.aborted
              ) {
                reject(new DOMException("Aborted", "AbortError"));
                return;
              }
              reject(new RetryableNetworkError());
            };

            xhr.onabort = () => {
              if (settled) return;
              settled = true;
              cleanup();
              reject(new DOMException("Aborted", "AbortError"));
            };

            xhr.ontimeout = () => {
              if (settled) return;
              settled = true;
              cleanup();
              reject(new Error(UPLOAD_TIMEOUT_ERROR_MSG));
            };

            xhr.send(formData);
          }
        );
      } catch (err) {
        if (userCancelledRef.current || !isMountedRef.current || isAbortError(err)) {
          throw err;
        }
        if (err instanceof RetryableNetworkError) {
          lastNetworkErr = err;
          if (attempt < 2) {
            await waitWithAbort(2500, controller.signal);
            continue;
          }
          throw lastNetworkErr;
        }
        throw err;
      } finally {
        clearProcessingInterval();
      }

      // If server responded with 502/503/504 (starting up), retry after short delay
      if ([502, 503, 504].includes(res.status) && attempt < 2) {
        await waitWithAbort(2500, controller.signal);
        continue;
      }
      return res;
    }

    throw lastNetworkErr || new Error("Failed to connect to the backend server.");
  };

  const validateFile = (file: File): string | null => {
    if (!file) {
      return "Couldn't read this file — it may be corrupt or password-protected. Nothing was saved.";
    }
    const maxAllowed = isPro ? PRO_MAX_FILE_SIZE_BYTES : FREE_MAX_FILE_SIZE_BYTES;
    if (file.size > maxAllowed) {
      return "That's a big one. Free takes up to 10 MB — Pro takes 100.";
    }
    const name = file?.name ?? "";
    const dotIdx = name.lastIndexOf(".");
    const ext = dotIdx > 0 ? name.slice(dotIdx).toLowerCase() : "";
    if (!ext || !ALLOWED_EXTENSIONS.includes(ext)) {
      return "Couldn't read this file — it may be corrupt or password-protected. Nothing was saved.";
    }
    return null;
  };

  const handleFile = async (file: File) => {
    if (isUploading || isSubmittingUrl) return;
    setErrorMessage(null);
    setSuccessInfo(null);

    const validationError = validateFile(file);
    if (validationError) {
      setErrorMessage(validationError);
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
      return;
    }

    userCancelledRef.current = false;
    setProgressPercent(5);
    setStatusLabel("Uploading document…");
    setIsUploading(true);

    try {
      const token = await getOptionalAuthToken();
      if (userCancelledRef.current || !isMountedRef.current) {
        return;
      }

      const formData = new FormData();
      formData.append("file", file);

      const endpoint = `${apiUrl.replace(/\/$/, "")}/v1/ingest`;
      const res = await uploadWithRetry(endpoint, formData, token, UPLOAD_TIMEOUT_MS);

      if (res.status < 200 || res.status >= 300) {
        const errJson = parseJsonSafely<IngestErrorResponse>(res.responseText);
        const code = errJson?.detail?.error?.code || errJson?.error?.code;
        const msg = errJson?.detail?.error?.message || errJson?.error?.message;
        if (code === "plan_limit_reached" || code === "doc_too_large" || res.status === 413 || res.status === 402) {
          throw new Error(msg || "That's a big one. Free takes up to 10 MB — Pro takes 100.");
        }
        if (code === "doc_unreadable") {
          throw new Error("Couldn't read this file — it may be corrupt or password-protected. Nothing was saved.");
        }
        if (res.status === 404 || res.status >= 500) {
          throw new Error(`Citation engine is unreachable (${res.status}). The backend space may still be starting up — please try again in a moment.`);
        }
        throw new Error(msg || "Couldn't read this file — it may be corrupt or password-protected. Nothing was saved.");
      }

      const data = parseJsonSafely<IngestSuccessResponse>(res.responseText);
      if (!data) {
        throw new Error("Received an invalid response from the citation engine. Please try again.");
      }
      if (userCancelledRef.current || !isMountedRef.current) {
        return;
      }
      const chunkCount = data.chunk_count || 0;
      const pageCount = data.page_count || 1;
      const filename = data.filename || file.name;
      const sessionId = data.session_id;

      setProgressPercent(100);
      setSuccessInfo({ count: chunkCount, filename });

      onUploadSuccess({
        sessionId,
        filename,
        chunkCount,
        pageCount,
      });
    } catch (err: unknown) {
      if (userCancelledRef.current || !isMountedRef.current) {
        return;
      }
      if (isAbortError(err)) {
        setErrorMessage("Upload was cancelled. Please try again.");
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === "Load failed" || msg === "Failed to fetch" || msg.toLowerCase().includes("networkerror")) {
        setErrorMessage(NETWORK_ERROR_MSG);
      } else {
        setErrorMessage(msg);
      }
    } finally {
      abortControllerRef.current = null;
      if (isMountedRef.current) {
        setIsUploading(false);
        setProgressPercent(0);
        setStatusLabel("Uploading document…");
      }
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
    }
  };

  const handleUrlSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isUploading || isSubmittingUrl || !urlInput.trim()) return;

    setErrorMessage(null);
    setSuccessInfo(null);
    userCancelledRef.current = false;
    setIsSubmittingUrl(true);

    try {
      const token = await getOptionalAuthToken();
      if (userCancelledRef.current || !isMountedRef.current) {
        return;
      }

      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (token) {
        headers["Authorization"] = `Bearer ${token}`;
      }

      const endpoint = `${apiUrl.replace(/\/$/, "")}/v1/ingest/url`;
      const res = await fetchWithRetry(
        endpoint,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ url: urlInput.trim() }),
        },
        URL_TIMEOUT_MS
      );

      if (!res.ok) {
        const errJson = await res.json().catch(() => null);
        const code = errJson?.detail?.error?.code || errJson?.error?.code;
        const msg = errJson?.detail?.error?.message || errJson?.error?.message;
        if (code === "url_blocked") {
          throw new Error("That link points somewhere private — we don't fetch those. Safety thing.");
        }
        if (res.status === 404 || res.status >= 500) {
          throw new Error(`Citation engine is unreachable (${res.status}). The backend space may still be starting up — please try again in a moment.`);
        }
        throw new Error(msg || "Couldn't read from that URL. Check the link and try again.");
      }

      const data = await res.json();
      if (userCancelledRef.current || !isMountedRef.current) {
        return;
      }
      const chunkCount = data.chunk_count || 0;
      const pageCount = data.page_count || 1;
      const filename = data.filename || data.title || urlInput.trim();
      const sessionId = data.session_id;

      setSuccessInfo({ count: chunkCount, filename });
      setUrlInput("");
      setIsUrlMode(false);

      onUploadSuccess({
        sessionId,
        filename,
        chunkCount,
        pageCount,
      });
    } catch (err: unknown) {
      if (userCancelledRef.current || !isMountedRef.current) {
        return;
      }
      if (isAbortError(err)) {
        setErrorMessage(
          "Upload timed out waiting for the citation engine. Please check your connection and try again."
        );
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === "Load failed" || msg === "Failed to fetch" || msg.toLowerCase().includes("networkerror")) {
        setErrorMessage("Could not reach the citation engine. If the cloud backend was sleeping, please wait a few seconds and try again.");
      } else {
        setErrorMessage(msg);
      }
    } finally {
      abortControllerRef.current = null;
      if (isMountedRef.current) {
        setIsSubmittingUrl(false);
      }
    }
  };

  return (
    <div className={`relative ${className}`}>
      {successInfo && (
        <motion.div
          initial={{ rotateX: shouldReduceMotion ? 0 : 8, opacity: 0 }}
          animate={{ rotateX: 0, opacity: 1 }}
          transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
          className="mb-3 px-3.5 py-2.5 rounded-interactive bg-accent-primary/10 border border-accent-primary/30 text-ink-primary text-xs font-medium flex items-center justify-between shadow-xs"
        >
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-accent-primary flex-shrink-0" />
            <span>
              <strong className="font-mono">{animatedCount}</strong> chunks ready — ask away.
            </span>
          </div>
          <motion.button
            type="button"
            onClick={() => setSuccessInfo(null)}
            whileHover={shouldReduceMotion ? undefined : { scale: 1.15 }}
            whileTap={shouldReduceMotion ? undefined : { scale: 0.9 }}
            className="text-ink-ghost hover:text-ink-primary text-xs font-mono ml-2 p-0.5 rounded cursor-pointer"
            aria-label="Dismiss banner"
          >
            <X className="w-3.5 h-3.5" />
          </motion.button>
        </motion.div>
      )}

      {errorMessage && (
        <div className="mb-3 px-3.5 py-2.5 rounded-interactive bg-danger/10 border-l-4 border-l-danger border border-border text-ink-primary text-xs font-medium flex items-center justify-between shadow-xs animate-fade-in">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-danger flex-shrink-0" />
            <span>{errorMessage}</span>
          </div>
          <button
            type="button"
            onClick={() => setErrorMessage(null)}
            className="text-ink-ghost hover:text-ink-primary text-xs font-mono ml-2 p-0.5 rounded cursor-pointer transition-transform duration-120 hover:scale-110 active:scale-90"
            aria-label="Dismiss error"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Mode Switcher */}
      <div className="flex items-center justify-between mb-2 px-1">
        <span className="text-[11px] font-mono text-gray-warm uppercase tracking-wider">
          {isUrlMode ? "Web Link" : "File Upload"}
        </span>
        <button
          type="button"
          disabled={isUploading || isSubmittingUrl}
          onClick={() => {
            setIsUrlMode(!isUrlMode);
            setErrorMessage(null);
          }}
          className="text-xs text-accent-primary hover:underline font-medium inline-flex items-center gap-1 transition-all duration-150 hover:translate-x-0.5 active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {isUrlMode ? "Upload file instead" : "Paste a URL instead"}
        </button>
      </div>

      {isUrlMode ? (
        /* URL Input Form */
        <form
          onSubmit={handleUrlSubmit}
          className="flex items-center gap-2 p-2 rounded-interactive border border-border bg-bg-surface"
        >
          <div className="relative flex-1">
            <Link2 className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-ink-ghost" />
            <input
              type="url"
              required
              placeholder="https://example.com/handbook.html"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              className="w-full pl-9 pr-3 py-2 text-xs rounded-input bg-bg-sunken border border-border text-ink-primary placeholder:text-ink-ghost focus:outline-none focus:ring-1 focus:ring-accent-primary"
            />
          </div>
          <Button
            type="submit"
            size="sm"
            disabled={isSubmittingUrl || !urlInput.trim()}
            className="text-xs h-8 px-3"
          >
            {isSubmittingUrl ? "Fetching…" : "Fetch"}
            <ArrowRight className="w-3.5 h-3.5 ml-1" />
          </Button>
        </form>
      ) : (
        /* Drag & Drop Target with Waving Border on Drag-over */
        <motion.div
          onDragOver={(e) => {
            e.preventDefault();
            setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setIsDragging(false);
            if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
              handleFile(e.dataTransfer.files[0]);
            }
          }}
          onClick={() => !isUploading && fileInputRef.current?.click()}
          role="button"
          tabIndex={0}
          aria-label="Upload document"
          onKeyDown={(e) => {
            if (!isUploading && (e.key === "Enter" || e.key === " ")) {
              e.preventDefault();
              fileInputRef.current?.click();
            }
          }}
          whileHover={shouldReduceMotion ? undefined : { scale: 1.008, y: -2 }}
          whileTap={shouldReduceMotion ? undefined : { scale: 0.992 }}
          transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
          className={`group relative rounded-interactive p-6 text-center cursor-pointer bg-bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary ${
            isDragging
              ? "waving-border bg-accent-primary/5 shadow-sm"
              : "border border-dashed border-border hover:border-accent-primary/60 hover:bg-bg-sunken/40 shadow-xs"
          } ${isUploading ? "pointer-events-none opacity-90" : ""}`}
        >
          <input
            ref={fileInputRef}
            type="file"
            accept=".pdf,.md,.txt,.docx,.pptx,.xlsx,.xlsm,.html,.htm"
            onChange={(e) => {
              if (e.target.files && e.target.files.length > 0) {
                handleFile(e.target.files[0]);
              }
            }}
            className="hidden"
          />

          <div className="flex flex-col items-center justify-center gap-2">
            {isUploading ? (
              <div className="w-full max-w-xs space-y-3">
                <div className="w-full bg-bg-sunken h-1.5 rounded-full overflow-hidden border border-border">
                  <div
                    className="bg-accent-primary h-full transition-all duration-300 ease-out"
                    style={{ width: `${progressPercent}%` }}
                  />
                </div>
                <div className="flex items-center justify-between gap-2 text-[11px] font-mono text-gray-warm">
                  <span className="text-left">{statusLabel}</span>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="text-ink-ghost">{progressPercent}%</span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        userCancelledRef.current = true;
                        abortControllerRef.current?.abort();
                      }}
                      className="pointer-events-auto cursor-pointer text-[11px] font-mono text-ink-ghost hover:text-danger underline-offset-2 hover:underline transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent-primary rounded px-1"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              <>
                <div className="w-10 h-10 rounded-full bg-bg-sunken border border-border text-accent-primary flex items-center justify-center transition-all duration-200 ease-out group-hover:scale-110 group-hover:-translate-y-1 group-hover:border-accent-primary/40 group-hover:shadow-xs">
                  <UploadCloud className="w-5 h-5 transition-transform duration-200 group-hover:scale-105" />
                </div>
                <div>
                  <h3 className="text-sm font-semibold text-ink-primary font-display">
                    {isDragging ? "Looks like a document. Let it go." : "Drop a document"}
                  </h3>
                  <p className="text-xs text-gray-warm mt-1">
                    PDF, Word, PowerPoint, Excel, Markdown, or paste a URL
                  </p>
                </div>
              </>
            )}
          </div>
        </motion.div>
      )}
    </div>
  );
}
