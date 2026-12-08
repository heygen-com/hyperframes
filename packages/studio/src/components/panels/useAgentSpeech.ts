import { useEffect, useRef, useState } from "react";

interface SpeechResult {
  0: { transcript: string };
}

export interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: ArrayLike<SpeechResult>;
}

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start(): void;
  stop(): void;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
}

/** The speech engine takes one language. That language is the browser's, not a fixed English tag. */
export function speechLanguage(languages: readonly string[], documentLang: string): string {
  for (const tag of languages) {
    const trimmed = tag.trim();
    if (trimmed) return trimmed;
  }
  return documentLang.trim();
}

function recognitionCtor(): (new () => SpeechRecognitionLike) | null {
  const speech = window as typeof window & {
    SpeechRecognition?: new () => SpeechRecognitionLike;
    webkitSpeechRecognition?: new () => SpeechRecognitionLike;
  };
  return speech.SpeechRecognition ?? speech.webkitSpeechRecognition ?? null;
}

/** Continuous recognition reports later phrases at resultIndex > 0; keep every phrase in this session. */
export function collectedTranscript(event: SpeechRecognitionEventLike): string {
  let transcript = "";
  for (let i = 0; i < event.results.length; i += 1) {
    transcript += event.results[i]?.[0]?.transcript ?? "";
  }
  return transcript;
}

export function useAgentSpeech(options: {
  onTranscript: (text: string) => void;
  onNotice: (message: string, tone?: "error" | "info") => void;
}): { recording: boolean; toggle: (current?: string) => void } {
  const [recording, setRecording] = useState(false);
  const recordingRef = useRef(false);
  const engine = useRef<SpeechRecognitionLike | null>(null);
  const prefix = useRef("");
  const optionsRef = useRef(options);
  optionsRef.current = options;

  useEffect(() => {
    const Ctor = recognitionCtor();
    if (!Ctor) return;
    const recognition = new Ctor();
    const lang = speechLanguage(navigator.languages, document.documentElement.lang);
    if (lang) recognition.lang = lang;
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.onstart = () => {
      recordingRef.current = true;
      setRecording(true);
      optionsRef.current.onNotice("Listening…");
    };
    recognition.onresult = (event) => {
      optionsRef.current.onTranscript(prefix.current + collectedTranscript(event));
    };
    recognition.onerror = (event) => {
      recordingRef.current = false;
      setRecording(false);
      const denied = event.error === "not-allowed";
      optionsRef.current.onNotice(
        denied ? "Microphone permission denied" : "Could not capture voice",
        "error",
      );
    };
    recognition.onend = () => {
      recordingRef.current = false;
      setRecording(false);
    };
    engine.current = recognition;
    return () => {
      recognition.onstart = null;
      recognition.onresult = null;
      recognition.onerror = null;
      recognition.onend = null;
      recognition.stop();
      engine.current = null;
    };
  }, []);

  const toggle = (current = "") => {
    const recognition = engine.current;
    if (!recognition) {
      optionsRef.current.onNotice("This browser cannot capture voice", "error");
      return;
    }
    if (recordingRef.current) {
      recognition.stop();
      return;
    }
    prefix.current = speechPrefix(current);
    recordingRef.current = true;
    try {
      recognition.start();
    } catch {
      recordingRef.current = false;
      recognition.stop();
    }
  };

  return { recording, toggle };
}

function speechPrefix(current: string): string {
  return current.trim() === "" ? "" : `${current} `;
}
