import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenRouterTranscriptionProvider } from "../src/providers/transcription";
import {
  buildSummarizationPrompt,
  OpenRouterLlmProvider,
  resolveDepthProfile,
} from "../src/providers/llm";

describe("OpenRouter STT & LLM providers", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends base64 audio + Azure diarization options to OpenRouter MAI-Transcribe 2 and parses segments", async () => {
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      capturedUrl = String(input);
      capturedInit = init;
      return new Response(
        JSON.stringify({
          language: "zh",
          duration: 6.4,
          text: "Hello there. 我们今天聊架构。",
          segments: [
            { id: 0, start: 0.0, end: 1.5, text: "Hello there.", speaker: 0 },
            {
              id: 1,
              start: 1.8,
              end: 4.2,
              text: "我们今天聊架构。",
              speaker: 1,
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    const provider = new OpenRouterTranscriptionProvider(
      "sk-or-test-key",
      "microsoft/mai-transcribe-2",
      "https://recorder.example.com"
    );

    const sampleBytes = new TextEncoder().encode("fake-m4a-audio").buffer as ArrayBuffer;
    const res = await provider.transcribe({
      audioBytes: sampleBytes,
      contentType: "audio/mp4",
      filename: "chunk_0000.m4a",
      customVocabulary: ["Cloudflare", "Vectorize"],
    });

    expect(capturedUrl).toBe(
      "https://openrouter.ai/api/v1/audio/transcriptions"
    );
    const headers = capturedInit?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer sk-or-test-key");

    const parsedBody = JSON.parse(String(capturedInit?.body));
    expect(parsedBody.model).toBe("microsoft/mai-transcribe-2");
    expect(parsedBody.input_audio.format).toBe("m4a");
    expect(parsedBody.response_format).toBe("verbose_json");
    expect(parsedBody.provider.options.azure.diarization.enabled).toBe(true);
    expect(parsedBody.keyterms).toEqual(["Cloudflare", "Vectorize"]);

    expect(res.provider).toBe("openrouter:microsoft/mai-transcribe-2");
    expect(res.segments).toHaveLength(2);
    expect(res.segments[0]).toMatchObject({
      speakerId: "speaker_0",
      speakerLabel: "Speaker 1",
      startMs: 0,
      endMs: 1500,
      text: "Hello there.",
    });
    expect(res.segments[1]).toMatchObject({
      speakerId: "speaker_1",
      speakerLabel: "Speaker 2",
      startMs: 1800,
      endMs: 4200,
      text: "我们今天聊架构。",
    });
    expect(res.detectedLanguages).toEqual(expect.arrayContaining(["en", "zh"]));
  });

  it("retries without unsupported keyterms on HTTP 400 and groups word-level speakers", async () => {
    let callCount = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      callCount += 1;
      const body = JSON.parse(String(init?.body));
      if (callCount === 1) {
        expect(body.keyterms).toBeDefined();
        return new Response("keyterms unsupported", { status: 400 });
      }
      expect(body.keyterms).toBeUndefined();
      return new Response(
        JSON.stringify({
          text: "Hi there. Sounds good.",
          words: [
            { word: "Hi", start: 0.0, end: 0.3, speaker: 0 },
            { word: "there.", start: 0.3, end: 0.7, speaker: 0 },
            { word: "Sounds", start: 1.0, end: 1.4, speaker: 1 },
            { word: "good.", start: 1.4, end: 1.8, speaker: 1 },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    const provider = new OpenRouterTranscriptionProvider(
      "sk-or-test-key",
      "google/gemini-3.5-transcribe"
    );

    const res = await provider.transcribe({
      audioBytes: new TextEncoder().encode("abc").buffer as ArrayBuffer,
      contentType: "audio/mp4",
      filename: "chunk.m4a",
      customVocabulary: ["OpenRouter"],
    });

    expect(callCount).toBe(2);
    expect(res.segments).toHaveLength(2);
    expect(res.segments[0].text).toBe("Hi there.");
    expect(res.segments[1].text).toBe("Sounds good.");
    expect(res.segments[1].speakerId).toBe("speaker_1");
  });

  it("joins CJK + English word-level diarization cleanly for ElevenLabs Scribe v2", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      return new Response(
        JSON.stringify({
          language: "zho",
          segments: [{ id: 0, start: 0, end: 5.0, text: "我们讨论 Pixel Watch。好的。" }],
          words: [
            { word: "我", start: 0.0, end: 0.2, speaker: 0, speaker_label: "speaker_0" },
            { word: "们", start: 0.2, end: 0.4, speaker: 0, speaker_label: "speaker_0" },
            { word: "讨", start: 0.4, end: 0.6, speaker: 0, speaker_label: "speaker_0" },
            { word: "论", start: 0.6, end: 0.8, speaker: 0, speaker_label: "speaker_0" },
            { word: "Pixel", start: 0.8, end: 1.2, speaker: 0, speaker_label: "speaker_0" },
            { word: "Watch", start: 1.2, end: 1.6, speaker: 0, speaker_label: "speaker_0" },
            { word: "。", start: 1.6, end: 1.7, speaker: 0, speaker_label: "speaker_0" },
            { word: "好", start: 2.0, end: 2.3, speaker: 1, speaker_label: "speaker_1" },
            { word: "的", start: 2.3, end: 2.6, speaker: 1, speaker_label: "speaker_1" },
            { word: "。", start: 2.6, end: 2.7, speaker: 1, speaker_label: "speaker_1" },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    const provider = new OpenRouterTranscriptionProvider(
      "sk-or-test-key",
      "elevenlabs/scribe-v2"
    );

    const res = await provider.transcribe({
      audioBytes: new TextEncoder().encode("m4a").buffer as ArrayBuffer,
      contentType: "audio/mp4",
      filename: "chunk.m4a",
    });

    expect(res.segments).toHaveLength(2);
    expect(res.segments[0]).toMatchObject({
      speakerId: "speaker_0",
      speakerLabel: "Speaker 1",
      text: "我们讨论 Pixel Watch。",
    });
    expect(res.segments[1]).toMatchObject({
      speakerId: "speaker_1",
      speakerLabel: "Speaker 2",
      text: "好的。",
    });
    expect(res.detectedLanguages).toEqual(expect.arrayContaining(["zh", "en"]));
  });

  it("encodes large audio payloads natively without btoa/fromCharCode string copying and sends valid JSON", async () => {
    const btoaSpy = vi.spyOn(globalThis, "btoa");
    let capturedBody = "";

    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      capturedBody = String(init?.body ?? "");
      return new Response(
        JSON.stringify({
          language: "en",
          segments: [{ id: 0, start: 0, end: 1.0, text: "Test chunk.", speaker: 0 }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    const provider = new OpenRouterTranscriptionProvider(
      "sk-or-test-key",
      "elevenlabs/scribe-v2"
    );

    const largeAudio = new Uint8Array(256 * 1024);
    for (let i = 0; i < largeAudio.length; i++) largeAudio[i] = i & 0xff;

    const res = await provider.transcribe({
      audioBytes: largeAudio.buffer as ArrayBuffer,
      contentType: "audio/mp4",
      filename: "chunk_0002.m4a",
    });

    expect(btoaSpy).not.toHaveBeenCalled();
    const parsed = JSON.parse(capturedBody);
    expect(parsed.model).toBe("elevenlabs/scribe-v2");
    expect(parsed.input_audio.format).toBe("m4a");
    const expectedB64 = (
      globalThis as unknown as {
        Buffer: { from(u: Uint8Array): { toString(enc: string): string } };
      }
    ).Buffer.from(largeAudio).toString("base64");
    expect(parsed.input_audio.data).toBe(expectedB64);
    expect(res.segments).toHaveLength(1);
  });

  it("summarizes via OpenRouter Gemini 4 Hydrogen and parses structured JSON", async () => {
    let capturedBody: Record<string, unknown> = {};

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(String(input)).toBe(
        "https://openrouter.ai/api/v1/chat/completions"
      );
      capturedBody = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({
          model: "google/gemini-4-hydrogen",
          choices: [
            {
              message: {
                content: JSON.stringify({
                  title: "Pixel Watch OpenRouter Setup",
                  languageTags: ["zh", "en"],
                  overview: "Aligned on using OpenRouter for both STT and LLM.",
                  keyPoints: ["Use MAI-Transcribe 2", "Use Gemini 4 Hydrogen"],
                  decisions: ["Single OPENROUTER_API_KEY secret"],
                  actionItems: [
                    {
                      title: "Deploy Worker with OPENROUTER_API_KEY",
                      assignee: "Speaker 1",
                      dueDate: null,
                      sourceStartMs: 0,
                    },
                  ],
                  speakerReconciliation: {},
                  detailedNotes: "## 1. [00:00] OpenRouter Architecture\n\n- Agreed to use a single API key.",
                  inferredSpeakers: { speaker_0: "Yipeng" },
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    const llm = new OpenRouterLlmProvider(
      "sk-or-test-key",
      "google/gemini-4-hydrogen"
    );

    const summary = await llm.summarize({
      transcriptLines: [
        {
          startMs: 0,
          speakerId: "speaker_0",
          speakerLabel: "Speaker 1",
          text: "我们就用 OpenRouter 配 MAI-Transcribe 2 和 Gemini 4 Hydrogen。",
          chunkSeq: 0,
        },
      ],
      template: "meeting",
      consentMode: "conversation",
      recordedAt: "2026-11-29T16:50:00.000Z",
      existingSpeakers: [],
    });

    expect(capturedBody.model).toBe("google/gemini-4-hydrogen");
    expect(capturedBody.max_tokens).toBe(16384);
    expect(summary.title).toBe("Pixel Watch OpenRouter Setup");
    expect(summary.model).toBe("google/gemini-4-hydrogen");
    expect(summary.actionItems).toHaveLength(1);
    expect(summary.detailedNotes).toContain("## 1. [00:00] OpenRouter Architecture");
    expect(summary.inferredSpeakers).toEqual({ speaker_0: "Yipeng" });
  });

  it("scales summarization depth profile for short vs long recordings", () => {
    const shortProfile = resolveDepthProfile({
      transcriptLines: [
        { startMs: 30_000, speakerId: "speaker_0", speakerLabel: "Speaker 1", text: "Quick reminder to buy milk.", chunkSeq: 0 },
      ],
      template: "solo",
      consentMode: "solo",
      recordedAt: "2026-12-01T22:00:00.000Z",
      existingSpeakers: [],
    });
    expect(shortProfile.tier).toBe("short");

    const longPrompt = buildSummarizationPrompt({
      transcriptLines: [
        { startMs: 0, speakerId: "speaker_0", speakerLabel: "Speaker 1", text: "Intro about unified models.", chunkSeq: 0 },
        { startMs: 55 * 60_000, speakerId: "speaker_1", speakerLabel: "Speaker 2", text: "Wrapping up behavior tree RL discussion.", chunkSeq: 3 },
      ],
      template: "deep_dive",
      consentMode: "conversation",
      recordedAt: "2026-12-01T22:02:00.000Z",
      existingSpeakers: [{ speakerId: "speaker_0", displayName: "Speaker 1" }],
    });
    expect(longPrompt.system).toContain("Conversation depth tier: LONG");
    expect(longPrompt.system).toContain("4-8 chronological numbered topic chapters");
    expect(longPrompt.system).toContain("inferredSpeakers");
    expect(longPrompt.user).toContain("Existing speakers: speaker_0=\"Speaker 1\"");
  });
});
