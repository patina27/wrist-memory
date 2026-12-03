import type {
  Env,
  LlmProvider,
  SummarizationInput,
  SummaryResult,
} from "../types";
import { formatTimestamp } from "../lib/text";
import { formatLocalDateContext, getConfiguredTimezone } from "../lib/time";
import { inferLanguagesFromText } from "./transcription";

const TEMPLATE_GUIDANCE: Record<string, string> = {
  meeting:
    "Focus on meeting outcomes and substantive discussion: participants/context, chronological topic breakdown with each speaker's concrete arguments/tradeoffs, explicit decisions reached (with rejected alternatives if mentioned), open questions, and concrete action items with owners/deadlines.",
  deep_dive:
    "Focus on capturing a technical or intellectual deep-dive with high fidelity: participant backgrounds/context, chronological topic chapters preserving specific technical claims, causal reasoning, experiments/metrics, named papers/projects/people, analogies, standout quotes, agreements vs. disagreements, and open questions.",
  lecture:
    "Focus on educational synthesis: core thesis, chronological concept chapters, definitions of technical terms, concrete examples/cases, frameworks, and study follow-ups.",
  interview:
    "Focus on insights from the interviewee: background context, key themes chronologically, standout claims/quotes with reasoning, concrete stories/examples, open questions, and follow-up actions.",
  brainstorm:
    "Focus on ideas explored: problem framing, promising directions grouped by theme, concrete tradeoffs/objections raised by each speaker, and next experiments.",
  solo:
    "Focus on capturing a personal voice memo cleanly: core idea, structured supporting thoughts in order, specific people/dates/numbers mentioned, and reminders/to-dos.",
};

interface DepthProfile {
  tier: "short" | "medium" | "long";
  durationMinutes: number;
  totalChars: number;
  overviewGuide: string;
  keyPointsGuide: string;
  detailedNotesGuide: string;
}

export function resolveDepthProfile(input: SummarizationInput): DepthProfile {
  const maxStartMs = input.transcriptLines.reduce(
    (max, l) => Math.max(max, l.startMs),
    0
  );
  const durationMinutes = Math.round(maxStartMs / 60_000);
  const totalChars = input.transcriptLines.reduce(
    (sum, l) => sum + l.text.length,
    0
  );

  if (durationMinutes >= 25 || totalChars >= 10_000) {
    return {
      tier: "long",
      durationMinutes,
      totalChars,
      overviewGuide:
        "4-6 sentence executive summary covering who participated, the context/background, the main arc of topics covered, and the key takeaways or outcomes.",
      keyPointsGuide:
        "10-16 dense, concrete takeaways (not vague topic labels). Prefix each item with `[MM:SS] Topic —` and include the specific claim, reasoning, and concrete names/numbers/examples.",
      detailedNotesGuide: [
        "Write thorough, high-signal Markdown notes structured like expert human meeting notes (~1,200-2,500 Chinese chars or ~800-1,800 English words):",
        "1. Start with a concise metadata block (`**参与者与背景**` / `**Participants & Context**`) strictly inferred from the transcript (names, affiliations/roles, why they are talking). Never invent facts not in the transcript.",
        "2. Organize the body into 4-8 chronological numbered topic chapters: `## 1. [MM:SS] Topic Title`, `## 2. [MM:SS] Topic Title`, etc.",
        "3. Inside each chapter, attribute viewpoints clearly by speaker name/label (e.g., `**Sihan 的核心观点**`, `**Speaker 2 的分享/回应**`), preserving concrete arguments, causal reasoning, experiments/metrics, analogies, named papers/projects/companies, and 1-2 memorable near-verbatim quotes where impactful.",
        "4. Include a short `## 开放问题 / Open Questions` section if substantive unresolved questions were raised.",
      ].join("\n"),
    };
  }

  if (durationMinutes >= 10 || totalChars >= 3_000) {
    return {
      tier: "medium",
      durationMinutes,
      totalChars,
      overviewGuide:
        "3-5 sentence summary covering participants/context, main topics discussed, and key outcomes.",
      keyPointsGuide:
        "6-10 concrete, complete claims prefixed with `[MM:SS] Topic —` (preserve specific facts, reasoning, and named entities; no vague topic labels).",
      detailedNotesGuide: [
        "Write clean structured Markdown notes (~500-1,200 Chinese chars or ~350-900 English words):",
        "1. Brief 1-2 line participants/context header if inferable from transcript.",
        "2. 2-4 chronological numbered topic chapters (`## 1. [MM:SS] Topic Title`) with speaker-attributed arguments, concrete examples/numbers, and open questions.",
      ].join("\n"),
    };
  }

  return {
    tier: "short",
    durationMinutes,
    totalChars,
    overviewGuide: "2-3 sentence crisp summary of the core message and outcome.",
    keyPointsGuide:
      "3-5 specific, complete bullet points (each captures a concrete fact, claim, or thought — never a vague label).",
    detailedNotesGuide:
      "Return an empty string \"\" for very short clips (< 2 min) where overview + keyPoints already capture everything; otherwise 1-2 concise structured sections with `[MM:SS]` timestamps preserving exact details.",
  };
}

export function buildSummarizationPrompt(input: SummarizationInput): {
  system: string;
  user: string;
} {
  const guidance =
    TEMPLATE_GUIDANCE[input.template] ?? TEMPLATE_GUIDANCE.meeting;
  const depth = resolveDepthProfile(input);

  const transcriptBlock = input.transcriptLines
    .map(
      (l) =>
        `[chunk=${l.chunkSeq} t=${l.startMs}ms (${formatTimestamp(l.startMs)})] ${l.speakerId} (${l.speakerLabel}): ${l.text}`
    )
    .join("\n");

  const tz = getConfiguredTimezone(input.timeZone);
  const localDateContext = formatLocalDateContext(input.recordedAt, tz);

  const existingSpeakersNote =
    input.existingSpeakers.length > 0
      ? input.existingSpeakers
          .map((s) => `${s.speakerId}="${s.displayName}"`)
          .join(", ")
      : "none";

  const system = [
    "You are an expert personal memory & technical conversation note-taker (comparable to Granola / Plaud / human research notes).",
    "The transcript may contain English, Mandarin Chinese, or natural EN+ZH code-switching.",
    "Preserve English domain/technical terms verbatim and write primarily in the dominant language of the conversation.",
    guidance,
    "",
    `Conversation depth tier: ${depth.tier.toUpperCase()} (~${depth.durationMinutes} min, ~${depth.totalChars} chars).`,
    "Strict quality rules:",
    "- FAITHFULNESS: Every claim, person, paper/project, number, and quote MUST be grounded in the transcript. Never invent background facts or external connections not stated in the transcript.",
    "- ASR TYPO CLEANUP: Only when 100% unambiguous from technical context, silently fix obvious speech-to-text phonetic errors (e.g., 'Java' -> 'JEPA' when discussing LeCun/world models, 'Napa' -> 'NEPA' when discussing a vision model).",
    "- NO VAGUE LABELS: Bad: 'Discussed unified models and RL.' Good: 'Sihan argued that diffusion noise expands the input distribution to high-dimensional Gaussian space, degrading next-token prediction even under a single unified loss.'",
    "- EXCLUDE NOISE: Skip small talk, verbal fillers ('嗯嗯', '那个', 'you know'), audio tags (`[打字声]`, `[清喉咙]`), and tangents that led nowhere.",
    "- SPEAKER ATTRIBUTION (`inferredSpeakers`): If a speaker's real name is clearly stated or addressed in the transcript (e.g., someone asks '徐思涵是吗？' and speaker_0 confirms), map that canonical speaker ID (after chunk reconciliation, e.g. `speaker_0`) to their clean name in `inferredSpeakers` (e.g., `{\"speaker_0\": \"徐思涵 (Sihan Xu)\"}`). Only include speakers you are confident about; never guess.",
    "- DECISIONS: Include ONLY explicit conclusions or agreements actually reached (with brief context/alternatives if relevant). Return [] if the conversation was exploratory without firm decisions.",
    "- JUNK / ACCIDENTAL RECORDING CLASSIFICATION (`isJunk`, `junkReason`):",
    "  * Set `isJunk: true` ONLY when the recording is clearly accidental, unintelligible, or has no meaningful content worth keeping in memory — e.g. pocket/butt-dial noise, background TV/music without an intentional conversation, mic tests ('testing 1 2 3', '喂喂'), pure silence/coughing/rustling, or fleeting trivial logistical chatter with zero substantive topic, idea, story, decision, or reminder (e.g. 'pass the water', 'ok bye').",
    "  * Set `isJunk: false` for ANY genuine conversation, technical/work/personal discussion, casual catch-up with real topics, or intentional voice memo — even if brief. When in doubt, set `isJunk: false`.",
    "  * When `isJunk: true`, set `junkReason` to a concise 4-10 word explanation (e.g. 'Accidental pocket recording / background noise', '简短试音，无实质内容'); otherwise null.",
    "- ACTION ITEMS:",
    "  * Only concrete commitments or explicit follow-ups (skip hypotheticals).",
    "  * Resolve `assignee` to a real person's name whenever inferable (or 'Me' if solo mode / first-person commitment). Avoid raw IDs like 'speaker_1' when a name or role can be used cleanly.",
    "  * Resolve `dueDate` to ISO YYYY-MM-DD using the local recording date below whenever a concrete or relative deadline is mentioned (e.g., 'tomorrow', 'next Tuesday', 'by Friday', '这周五', '明天'); otherwise null.",
    "  * Set `sourceStartMs` to the approximate transcript timestamp (in ms) where the commitment was made.",
    "",
    "Length & structure requirements:",
    `- overview: ${depth.overviewGuide}`,
    `- keyPoints: ${depth.keyPointsGuide}`,
    `- detailedNotes:\n${depth.detailedNotesGuide}`,
    "",
    "Return ONLY valid JSON matching this exact schema (no markdown code fences around the JSON):",
    JSON.stringify({
      title: "Specific descriptive title (4-12 words / 8-24 Chinese chars)",
      languageTags: ["en", "zh"],
      overview: "Executive summary matching the depth tier above",
      keyPoints: ["[06:41] Topic — Complete concrete claim with reasoning"],
      detailedNotes: "## 1. [06:41] Topic Chapter\\n\\n**Speaker Name**: ...",
      decisions: ["Explicit decision made (empty array if none)"],
      actionItems: [
        {
          title: "Concrete next step",
          assignee: "Resolved person name or 'Me' or null",
          dueDate: "YYYY-MM-DD or null",
          sourceStartMs: 12000,
        },
      ],
      speakerReconciliation: {
        chunk1_speaker_1: "speaker_0",
      },
      inferredSpeakers: {
        speaker_0: "Confident real name if explicitly mentioned",
      },
      isJunk: false,
      junkReason: "Short reason only if isJunk is true, else null",
    }),
    "If there are multiple chunks and a speaker ID in a later chunk clearly continues a speaker from chunk 0, include that mapping in speakerReconciliation; otherwise return {}.",
  ].join("\n");

  const user = [
    `Recorded at (local ${tz}): ${localDateContext}`,
    `Recorded at (UTC): ${input.recordedAt}`,
    `Mode: ${input.consentMode}`,
    `Template: ${input.template}`,
    `Existing speakers: ${existingSpeakersNote}`,
    "",
    "Transcript:",
    transcriptBlock.slice(0, 180_000),
  ].join("\n");

  return { system, user };
}

function stripJsonFences(rawText: string): string {
  return rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
}

function sanitizeStringRecord(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string" && v.trim()) {
      out[k] = v.trim();
    }
  }
  return out;
}

function parseLlmJson(rawText: string, fallbackModel: string): SummaryResult {
  const parsed = JSON.parse(stripJsonFences(rawText)) as Partial<SummaryResult>;
  return {
    title:
      typeof parsed.title === "string" && parsed.title.trim()
        ? parsed.title.trim()
        : "Untitled Recording",
    languageTags: Array.isArray(parsed.languageTags)
      ? parsed.languageTags.filter((x): x is string => typeof x === "string")
      : [],
    overview:
      typeof parsed.overview === "string" && parsed.overview.trim()
        ? parsed.overview.trim()
        : "Summary unavailable.",
    keyPoints: Array.isArray(parsed.keyPoints)
      ? parsed.keyPoints.filter((x): x is string => typeof x === "string")
      : [],
    detailedNotes:
      typeof parsed.detailedNotes === "string"
        ? parsed.detailedNotes.trim()
        : "",
    decisions: Array.isArray(parsed.decisions)
      ? parsed.decisions.filter((x): x is string => typeof x === "string")
      : [],
    actionItems: Array.isArray(parsed.actionItems)
      ? parsed.actionItems
          .filter((a) => a && typeof a.title === "string" && a.title.trim())
          .map((a) => ({
            title: a.title.trim(),
            assignee: a.assignee ?? null,
            dueDate: a.dueDate ?? null,
            sourceStartMs:
              typeof a.sourceStartMs === "number" ? a.sourceStartMs : null,
          }))
      : [],
    speakerReconciliation: sanitizeStringRecord(parsed.speakerReconciliation),
    inferredSpeakers: sanitizeStringRecord(parsed.inferredSpeakers),
    isJunk: parsed.isJunk === true,
    junkReason:
      parsed.isJunk === true &&
      typeof parsed.junkReason === "string" &&
      parsed.junkReason.trim()
        ? parsed.junkReason.trim()
        : null,
    model: fallbackModel,
  };
}

export class AnthropicLlmProvider implements LlmProvider {
  readonly name = "anthropic";

  constructor(
    private readonly apiKey: string,
    private readonly model = "claude-sonnet-4-20250514"
  ) {}

  private async completeJson(
    system: string,
    user: string
  ): Promise<{ text: string; model: string }> {
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": this.apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: 16384,
        temperature: 0.2,
        system,
        messages: [{ role: "user", content: user }],
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`Anthropic LLM failed (${response.status}): ${errText}`);
    }

    const payload = (await response.json()) as {
      content?: Array<{ type: string; text?: string }>;
      model?: string;
    };
    return {
      text: payload.content?.find((c) => c.type === "text")?.text ?? "{}",
      model: payload.model ?? this.model,
    };
  }

  async summarize(input: SummarizationInput): Promise<SummaryResult> {
    const { system, user } = buildSummarizationPrompt(input);
    const { text, model } = await this.completeJson(system, user);
    return parseLlmJson(text, model);
  }
}

export class OpenAiLlmProvider implements LlmProvider {
  readonly name = "openai";

  constructor(
    private readonly apiKey: string,
    private readonly model = "gpt-4o-mini"
  ) {}

  private async completeJson(
    system: string,
    user: string
  ): Promise<{ text: string; model: string }> {
    const response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: 16384,
        temperature: 0.2,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`OpenAI LLM failed (${response.status}): ${errText}`);
    }

    const payload = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      model?: string;
    };
    return {
      text: payload.choices?.[0]?.message?.content ?? "{}",
      model: payload.model ?? this.model,
    };
  }

  async summarize(input: SummarizationInput): Promise<SummaryResult> {
    const { system, user } = buildSummarizationPrompt(input);
    const { text, model } = await this.completeJson(system, user);
    return parseLlmJson(text, model);
  }
}

export class OpenRouterLlmProvider implements LlmProvider {
  readonly name = "openrouter";

  constructor(
    private readonly apiKey: string,
    private readonly model = "google/gemini-4-hydrogen",
    private readonly siteUrl = "https://pixel-watch-recorder.local"
  ) {}

  private async completeJson(
    system: string,
    user: string
  ): Promise<{ text: string; model: string }> {
    const response = await fetch(
      "https://openrouter.ai/api/v1/chat/completions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
          "HTTP-Referer": this.siteUrl,
          "X-Title": "Pixel Watch Recorder",
        },
        body: JSON.stringify({
          model: this.model,
          max_tokens: 16384,
          temperature: 0.2,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
        }),
      }
    );

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`OpenRouter LLM failed (${response.status}): ${errText}`);
    }

    const payload = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      model?: string;
    };
    return {
      text: payload.choices?.[0]?.message?.content ?? "{}",
      model: payload.model ?? this.model,
    };
  }

  async summarize(input: SummarizationInput): Promise<SummaryResult> {
    const { system, user } = buildSummarizationPrompt(input);
    const { text, model } = await this.completeJson(system, user);
    return parseLlmJson(text, model);
  }
}

export class MockLlmProvider implements LlmProvider {
  readonly name = "mock";

  async summarize(input: SummarizationInput): Promise<SummaryResult> {
    const fullText = input.transcriptLines.map((l) => l.text).join(" ");
    const langs = inferLanguagesFromText(fullText);
    const firstLine = input.transcriptLines[0]?.text ?? "Voice recording";
    const title =
      input.consentMode === "solo"
        ? `Voice Memo: ${firstLine.slice(0, 42)}`
        : `Session Summary: ${firstLine.slice(0, 38)}`;

    return {
      title,
      languageTags: langs.length > 0 ? langs : ["en"],
      overview: `Captured ${input.transcriptLines.length} utterances (${input.template} template).`,
      keyPoints: input.transcriptLines
        .slice(0, 3)
        .map((l) => `${l.speakerLabel}: ${l.text.slice(0, 120)}`),
      decisions: [],
      actionItems:
        input.transcriptLines.length > 0
          ? [
              {
                title: "Review transcript and follow up on next steps",
                assignee: input.transcriptLines[0].speakerLabel,
                dueDate: null,
                sourceStartMs: input.transcriptLines[0].startMs,
              },
            ]
          : [],
      speakerReconciliation: {},
      model: "mock-llm",
    };
  }
}

export function createLlmProvider(env: Env): LlmProvider {
  const choice = (env.LLM_PROVIDER || "openrouter").toLowerCase();
  if (choice === "mock") {
    return new MockLlmProvider();
  }
  if (choice === "openrouter") {
    if (!env.OPENROUTER_API_KEY) {
      throw new Error(
        "LLM_PROVIDER is set to 'openrouter' but OPENROUTER_API_KEY secret is not configured."
      );
    }
    return new OpenRouterLlmProvider(
      env.OPENROUTER_API_KEY,
      env.OPENROUTER_LLM_MODEL || "google/gemini-4-hydrogen",
      env.PUBLIC_BASE_URL || "https://pixel-watch-recorder.local"
    );
  }
  if (choice === "openai") {
    if (!env.OPENAI_API_KEY) {
      throw new Error(
        "LLM_PROVIDER is set to 'openai' but OPENAI_API_KEY secret is not configured."
      );
    }
    return new OpenAiLlmProvider(
      env.OPENAI_API_KEY,
      env.OPENAI_LLM_MODEL || "gpt-4o-mini"
    );
  }
  if (!env.ANTHROPIC_API_KEY) {
    throw new Error(
      "LLM_PROVIDER is set to 'anthropic' but ANTHROPIC_API_KEY secret is not configured."
    );
  }
  return new AnthropicLlmProvider(
    env.ANTHROPIC_API_KEY,
    env.ANTHROPIC_MODEL || "claude-sonnet-4-20250514"
  );
}
