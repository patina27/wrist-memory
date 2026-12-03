import type {
  Env,
  TranscriptionInput,
  TranscriptionProvider,
  TranscriptionResult,
  TranscriptSegment,
} from "../types";

export class DeepgramTranscriptionProvider implements TranscriptionProvider {
  readonly name = "deepgram";

  constructor(
    private readonly apiKey: string,
    private readonly model = "nova-3"
  ) {}

  async transcribe(input: TranscriptionInput): Promise<TranscriptionResult> {
    const params = new URLSearchParams({
      model: this.model,
      language: "multi",
      diarize: "true",
      utterances: "true",
      punctuate: "true",
      smart_format: "true",
    });

    if (input.customVocabulary && input.customVocabulary.length > 0) {
      for (const term of input.customVocabulary.slice(0, 50)) {
        params.append("keyterm", term);
      }
    }

    const endpoint = `https://api.deepgram.com/v1/listen?${params.toString()}`;
    const useSignedUrl =
      Boolean(input.signedAudioUrl) &&
      input.signedAudioUrl!.startsWith("https://");

    const response = await fetch(endpoint, {
      method: "POST",
      headers: useSignedUrl
        ? {
            Authorization: `Token ${this.apiKey}`,
            "Content-Type": "application/json",
          }
        : {
            Authorization: `Token ${this.apiKey}`,
            "Content-Type": input.contentType || "audio/mp4",
          },
      body: useSignedUrl
        ? JSON.stringify({ url: input.signedAudioUrl })
        : input.audioBytes,
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`Deepgram ASR failed (${response.status}): ${errText}`);
    }

    const payload = (await response.json()) as {
      results?: {
        utterances?: Array<{
          start: number;
          end: number;
          transcript: string;
          speaker?: number;
          confidence?: number;
          languages?: string[];
        }>;
        channels?: Array<{
          detected_language?: string;
          alternatives?: Array<{
            transcript?: string;
            languages?: string[];
            confidence?: number;
          }>;
        }>;
      };
    };

    const segments: TranscriptSegment[] = [];
    const languages = new Set<string>();

    const utterances = payload.results?.utterances ?? [];
    if (utterances.length > 0) {
      for (const u of utterances) {
        const text = (u.transcript ?? "").trim();
        if (!text) continue;
        const speakerNum = u.speaker ?? 0;
        const lang = u.languages?.[0];
        if (lang) languages.add(lang);
        for (const l of u.languages ?? []) languages.add(l);
        segments.push({
          speakerId: `speaker_${speakerNum}`,
          speakerLabel: `Speaker ${speakerNum + 1}`,
          startMs: Math.round((u.start ?? 0) * 1000),
          endMs: Math.round((u.end ?? u.start ?? 0) * 1000),
          text,
          language: lang,
          confidence: u.confidence,
        });
      }
    } else {
      const alt = payload.results?.channels?.[0]?.alternatives?.[0];
      const detected = payload.results?.channels?.[0]?.detected_language;
      if (detected) languages.add(detected);
      for (const l of alt?.languages ?? []) languages.add(l);
      if (alt?.transcript?.trim()) {
        segments.push({
          speakerId: "speaker_0",
          speakerLabel: "Speaker 1",
          startMs: 0,
          endMs: 0,
          text: alt.transcript.trim(),
          language: detected,
          confidence: alt.confidence,
        });
      }
    }

    return {
      segments,
      detectedLanguages: Array.from(languages),
      provider: `deepgram:${this.model}`,
    };
  }
}

export class OpenAiTranscriptionProvider implements TranscriptionProvider {
  readonly name = "openai";

  constructor(
    private readonly apiKey: string,
    private readonly model = "gpt-4o-transcribe-diarize"
  ) {}

  async transcribe(input: TranscriptionInput): Promise<TranscriptionResult> {
    const form = new FormData();
    const blob = new Blob([input.audioBytes], {
      type: input.contentType || "audio/mp4",
    });
    form.append("file", blob, input.filename || "chunk.m4a");
    form.append("model", this.model);
    form.append(
      "response_format",
      this.model.includes("diarize") ? "diarized_json" : "verbose_json"
    );
    if (this.model.includes("diarize")) {
      form.append("chunking_strategy", "auto");
    }
    if (input.previousContext) {
      form.append("prompt", input.previousContext.slice(-400));
    } else if (input.customVocabulary && input.customVocabulary.length > 0) {
      form.append("prompt", input.customVocabulary.slice(0, 30).join(", "));
    }

    const response = await fetch(
      "https://api.openai.com/v1/audio/transcriptions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: form,
      }
    );

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`OpenAI ASR failed (${response.status}): ${errText}`);
    }

    const payload = (await response.json()) as {
      text?: string;
      language?: string;
      segments?: Array<{
        start?: number;
        end?: number;
        text?: string;
        speaker?: string;
      }>;
    };

    const segments: TranscriptSegment[] = [];
    const speakerIndex = new Map<string, number>();

    const normalizeSpeaker = (raw?: string): { id: string; label: string } => {
      const key = (raw ?? "speaker_0").trim();
      if (!speakerIndex.has(key)) {
        speakerIndex.set(key, speakerIndex.size);
      }
      const idx = speakerIndex.get(key)!;
      return {
        id: `speaker_${idx}`,
        label: `Speaker ${idx + 1}`,
      };
    };

    if (Array.isArray(payload.segments) && payload.segments.length > 0) {
      for (const seg of payload.segments) {
        const text = (seg.text ?? "").trim();
        if (!text) continue;
        const spk = normalizeSpeaker(seg.speaker);
        segments.push({
          speakerId: spk.id,
          speakerLabel: spk.label,
          startMs: Math.round((seg.start ?? 0) * 1000),
          endMs: Math.round((seg.end ?? seg.start ?? 0) * 1000),
          text,
          language: payload.language,
        });
      }
    } else if (payload.text?.trim()) {
      segments.push({
        speakerId: "speaker_0",
        speakerLabel: "Speaker 1",
        startMs: 0,
        endMs: 0,
        text: payload.text.trim(),
        language: payload.language,
      });
    }

    const detectedLanguages = payload.language
      ? [payload.language]
      : inferLanguagesFromText(segments.map((s) => s.text).join(" "));

    return {
      segments,
      detectedLanguages,
      provider: `openai:${this.model}`,
    };
  }
}

type NodeBufferStatic = {
  from(data: ArrayBuffer | Uint8Array): { toString(encoding: "base64"): string };
};

type Uint8ArrayWithToBase64 = Uint8Array & {
  toBase64?: () => string;
};

export class MalformedAudioError extends Error {
  readonly isMalformedAudio = true;

  constructor(message: string) {
    super(message);
    this.name = "MalformedAudioError";
  }
}

function readAscii4(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3]
  );
}

/**
 * Detects an unfinalized MP4/M4A file (e.g. Android MediaRecorder killed before stop())
 * that begins with a valid `ftyp` box but has no `moov` (or fragmented `moof`) box.
 * Non-MP4 inputs return false.
 */
export function isUnfinalizedMp4(input: ArrayBuffer | Uint8Array): boolean {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < 12) return false;
  if (readAscii4(bytes, 4) !== "ftyp") return false;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 0;
  let boxesSeen = 0;
  while (pos + 8 <= bytes.byteLength && boxesSeen < 1024) {
    boxesSeen++;
    let size = view.getUint32(pos, false);
    const boxType = readAscii4(bytes, pos + 4);
    if (boxType === "moov" || boxType === "moof") {
      return false;
    }
    if (size === 0) {
      break;
    }
    if (size === 1) {
      if (pos + 16 > bytes.byteLength) break;
      const hi = view.getUint32(pos + 8, false);
      const lo = view.getUint32(pos + 12, false);
      const extSize = hi * 0x100000000 + lo;
      if (extSize < 16) break;
      size = extSize;
    } else if (size < 8) {
      break;
    }
    pos += size;
  }

  return true;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  // Prefer native C++ Buffer (nodejs_compat) or ES2025 Uint8Array.toBase64 (~0.6-1ms vs ~77ms for String.fromCharCode+btoa on 5.5MB chunks)
  const nodeBuffer = (globalThis as { Buffer?: NodeBufferStatic }).Buffer;
  if (nodeBuffer && typeof nodeBuffer.from === "function") {
    return nodeBuffer.from(buffer).toString("base64");
  }
  const bytes = new Uint8Array(buffer) as Uint8ArrayWithToBase64;
  if (typeof bytes.toBase64 === "function") {
    return bytes.toBase64();
  }
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function inferAudioFormat(filename: string, contentType: string): string {
  const ext = filename.split(".").pop()?.toLowerCase();
  if (
    ext &&
    ["wav", "mp3", "flac", "m4a", "ogg", "webm", "aac", "mp4"].includes(ext)
  ) {
    return ext === "mp4" ? "m4a" : ext;
  }
  const ct = contentType.toLowerCase();
  if (ct.includes("wav")) return "wav";
  if (ct.includes("mpeg") || ct.includes("mp3")) return "mp3";
  if (ct.includes("flac")) return "flac";
  if (ct.includes("ogg")) return "ogg";
  if (ct.includes("webm")) return "webm";
  if (ct.includes("aac")) return "aac";
  return "m4a";
}

const WORD_CJK_RE = /[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/;
const WORD_CLOSING_PUNCT_RE = /^[,.;:!?)\]}，。；：！？、）】》]$/;

function smartJoinWords(words: string[]): string {
  let out = "";

  for (let i = 0; i < words.length; i++) {
    const token = words[i].trim();
    if (!token) continue;
    if (!out) {
      out = token;
      continue;
    }
    const prevChar = out[out.length - 1];
    const nextChar = token[0];
    if (
      WORD_CLOSING_PUNCT_RE.test(nextChar) ||
      (WORD_CJK_RE.test(prevChar) && WORD_CJK_RE.test(nextChar))
    ) {
      out += token;
    } else {
      out += ` ${token}`;
    }
  }
  return out.trim();
}

export class OpenRouterTranscriptionProvider implements TranscriptionProvider {
  readonly name = "openrouter";

  constructor(
    private readonly apiKey: string,
    private readonly model = "elevenlabs/scribe-v2",
    private readonly siteUrl = "https://pixel-watch-recorder.local"
  ) {}

  async transcribe(input: TranscriptionInput): Promise<TranscriptionResult> {
    const format = inferAudioFormat(
      input.filename || "chunk.m4a",
      input.contentType || "audio/mp4"
    );
    const base64Audio = arrayBufferToBase64(input.audioBytes);

    const isAzureMai = this.model.startsWith("microsoft/mai-transcribe");
    const isDeepgram = this.model.startsWith("deepgram/");

    const bodyMeta: Record<string, unknown> = {
      model: this.model,
      response_format: "verbose_json",
      timestamp_granularities: ["segment", "word"],
    };

    if (isAzureMai) {
      bodyMeta.provider = {
        options: {
          azure: {
            diarization: { enabled: true },
          },
        },
      };
    } else if (isDeepgram) {
      bodyMeta.language = "multi";
      bodyMeta.diarize = true;
      bodyMeta.provider = {
        options: {
          deepgram: {
            diarize: true,
            smart_format: true,
            punctuate: true,
          },
        },
      };
    } else {
      bodyMeta.diarize = true;
    }

    if (!isDeepgram && input.customVocabulary && input.customVocabulary.length > 0) {
      bodyMeta.keyterms = input.customVocabulary.slice(0, 50);
    }

    // Splice base64 directly without JSON.stringify scanning 7MB+ of [A-Za-z0-9+/=] characters
    const audioFieldSuffix = `,"input_audio":{"data":"${base64Audio}","format":${JSON.stringify(format)}}}`;

    const sendRequest = async (meta: Record<string, unknown>) => {
      const metaJson = JSON.stringify(meta);
      return fetch("https://openrouter.ai/api/v1/audio/transcriptions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
          "HTTP-Referer": this.siteUrl,
          "X-Title": "Pixel Watch Recorder",
        },
        body: `${metaJson.slice(0, -1)}${audioFieldSuffix}`,
      });
    };

    let response = await sendRequest(bodyMeta);
    let lastErrText = "";

    if (response.status === 400) {
      lastErrText = await response.text();
      if (/malformed audio|unsupported or malformed/i.test(lastErrText)) {
        throw new MalformedAudioError(
          `OpenRouter STT failed (400): ${lastErrText}`
        );
      }

      // Some STT models reject keyterms or top-level diarize with 400; retry cleanly without unsupported extras
      if (bodyMeta.keyterms || bodyMeta.diarize) {
        const fallbackMeta = { ...bodyMeta };
        if (fallbackMeta.keyterms) {
          delete fallbackMeta.keyterms;
          response = await sendRequest(fallbackMeta);
          lastErrText = response.ok ? "" : await response.text();
        }
        if (response.status === 400 && fallbackMeta.diarize) {
          delete fallbackMeta.diarize;
          response = await sendRequest(fallbackMeta);
          lastErrText = response.ok ? "" : await response.text();
        }
      }
    }

    if (!response.ok) {
      const errText = lastErrText || (await response.text());
      if (
        response.status === 400 &&
        /malformed audio|unsupported or malformed/i.test(errText)
      ) {
        throw new MalformedAudioError(
          `OpenRouter STT failed (400): ${errText}`
        );
      }
      throw new Error(`OpenRouter STT failed (${response.status}): ${errText}`);
    }

    const payload = (await response.json()) as {
      text?: string;
      language?: string;
      confidence?: number;
      segments?: Array<{
        start?: number;
        end?: number;
        text?: string;
        speaker?: number | string;
        speaker_label?: string;
        confidence?: number;
      }>;
      words?: Array<{
        word?: string;
        start?: number;
        end?: number;
        speaker?: number | string;
        speaker_label?: string;
        confidence?: number;
      }>;
    };

    const segments: TranscriptSegment[] = [];
    const speakerIndex = new Map<string, number>();

    const normalizeSpeaker = (
      raw?: number | string,
      explicitLabel?: string
    ): { id: string; label: string } => {
      const key =
        raw === undefined || raw === null ? "0" : String(raw).trim() || "0";
      if (!speakerIndex.has(key)) {
        speakerIndex.set(key, speakerIndex.size);
      }
      const idx = speakerIndex.get(key)!;
      const cleanLabel =
        explicitLabel &&
        explicitLabel.trim() &&
        !/^speaker[_\s-]?\d+$/i.test(explicitLabel.trim())
          ? explicitLabel.trim()
          : `Speaker ${idx + 1}`;
      return {
        id: `speaker_${idx}`,
        label: cleanLabel,
      };
    };

    const rawSegments = Array.isArray(payload.segments) ? payload.segments : [];
    const rawWords = Array.isArray(payload.words) ? payload.words : [];
    const segmentsHaveSpeaker = rawSegments.some(
      (s) => s.speaker !== undefined && s.speaker !== null
    );
    const wordsHaveSpeaker = rawWords.some(
      (w) => w.speaker !== undefined && w.speaker !== null
    );
    const distinctWordSpeakers = new Set(
      rawWords
        .filter((w) => w.speaker !== undefined && w.speaker !== null)
        .map((w) => String(w.speaker))
    );

    if (
      rawSegments.length > 0 &&
      (segmentsHaveSpeaker || !wordsHaveSpeaker || distinctWordSpeakers.size <= 1)
    ) {
      const singleWordSpeaker =
        distinctWordSpeakers.size === 1
          ? Array.from(distinctWordSpeakers)[0]
          : undefined;
      for (const seg of rawSegments) {
        const text = (seg.text ?? "").trim();
        if (!text) continue;
        const spk = normalizeSpeaker(
          seg.speaker ?? singleWordSpeaker,
          seg.speaker_label
        );
        segments.push({
          speakerId: spk.id,
          speakerLabel: spk.label,
          startMs: Math.round((seg.start ?? 0) * 1000),
          endMs: Math.round((seg.end ?? seg.start ?? 0) * 1000),
          text,
          language: payload.language,
          confidence: seg.confidence ?? payload.confidence,
        });
      }
    } else if (rawWords.length > 0) {
      // Multi-speaker word-level diarization (e.g. ElevenLabs Scribe v2): group consecutive words by speaker
      let currentSpeakerKey: string | null = null;
      let currentWords: string[] = [];
      let turnStart = 0;
      let turnEnd = 0;
      let currentLabel: string | undefined;

      const flushTurn = () => {
        if (currentWords.length === 0) return;
        const text = smartJoinWords(currentWords);
        if (!text) return;
        const spk = normalizeSpeaker(currentSpeakerKey ?? "0", currentLabel);
        segments.push({
          speakerId: spk.id,
          speakerLabel: spk.label,
          startMs: Math.round(turnStart * 1000),
          endMs: Math.round(turnEnd * 1000),
          text,
          language: payload.language,
          confidence: payload.confidence,
        });
      };

      for (const w of rawWords) {
        const token = (w.word ?? "").trim();
        if (!token) continue;
        const key =
          w.speaker === undefined || w.speaker === null
            ? "0"
            : String(w.speaker);
        if (currentSpeakerKey !== null && key !== currentSpeakerKey) {
          flushTurn();
          currentWords = [];
        }
        if (currentWords.length === 0) {
          currentSpeakerKey = key;
          currentLabel = w.speaker_label;
          turnStart = w.start ?? 0;
        }
        currentWords.push(token);
        turnEnd = w.end ?? w.start ?? turnEnd;
      }
      flushTurn();
    } else if (payload.text?.trim()) {
      segments.push({
        speakerId: "speaker_0",
        speakerLabel: "Speaker 1",
        startMs: 0,
        endMs: 0,
        text: payload.text.trim(),
        language: payload.language,
        confidence: payload.confidence,
      });
    }

    const inferredLangs = inferLanguagesFromText(
      segments.map((s) => s.text).join(" ")
    );
    const detectedSet = new Set<string>(inferredLangs);
    if (payload.language && payload.language !== "multi") {
      detectedSet.add(
        payload.language === "zho"
          ? "zh"
          : payload.language === "eng"
            ? "en"
            : payload.language
      );
    }

    return {
      segments,
      detectedLanguages: Array.from(detectedSet),
      provider: `openrouter:${this.model}`,
    };
  }
}

export class MockTranscriptionProvider implements TranscriptionProvider {
  readonly name = "mock";

  async transcribe(input: TranscriptionInput): Promise<TranscriptionResult> {
    const sizeKb = Math.max(1, Math.round(input.audioBytes.byteLength / 1024));
    return {
      segments: [
        {
          speakerId: "speaker_0",
          speakerLabel: "Speaker 1",
          startMs: 0,
          endMs: 4200,
          text: `We need to finalize the Pixel Watch recorder architecture before Friday (${sizeKb} KB chunk).`,
          language: "en",
          confidence: 0.98,
        },
        {
          speakerId: "speaker_1",
          speakerLabel: "Speaker 2",
          startMs: 4500,
          endMs: 9100,
          text: "好的，我们这周把 Cloudflare Workers 和 Remote MCP 的 OAuth 流程打通，然后测一下中英文混说。",
          language: "zh",
          confidence: 0.96,
        },
      ],
      detectedLanguages: ["en", "zh"],
      provider: "mock",
    };
  }
}

export function inferLanguagesFromText(text: string): string[] {
  const langs: string[] = [];
  if (/[A-Za-z]{2,}/.test(text)) langs.push("en");
  if (/[\u4e00-\u9fff]/.test(text)) langs.push("zh");
  return langs;
}

export function createTranscriptionProvider(env: Env): TranscriptionProvider {
  const choice = (env.ASR_PROVIDER || "openrouter").toLowerCase();
  if (choice === "mock") {
    return new MockTranscriptionProvider();
  }
  if (choice === "openrouter") {
    if (!env.OPENROUTER_API_KEY) {
      throw new Error(
        "ASR_PROVIDER is set to 'openrouter' but OPENROUTER_API_KEY secret is not configured."
      );
    }
    return new OpenRouterTranscriptionProvider(
      env.OPENROUTER_API_KEY,
      env.OPENROUTER_ASR_MODEL || "elevenlabs/scribe-v2",
      env.PUBLIC_BASE_URL || "https://pixel-watch-recorder.local"
    );
  }
  if (choice === "openai") {
    if (!env.OPENAI_API_KEY) {
      throw new Error(
        "ASR_PROVIDER is set to 'openai' but OPENAI_API_KEY secret is not configured."
      );
    }
    return new OpenAiTranscriptionProvider(
      env.OPENAI_API_KEY,
      env.OPENAI_ASR_MODEL || "gpt-4o-transcribe-diarize"
    );
  }
  if (!env.DEEPGRAM_API_KEY) {
    throw new Error(
      "ASR_PROVIDER is set to 'deepgram' but DEEPGRAM_API_KEY secret is not configured."
    );
  }
  return new DeepgramTranscriptionProvider(
    env.DEEPGRAM_API_KEY,
    env.DEEPGRAM_MODEL || "nova-3"
  );
}
