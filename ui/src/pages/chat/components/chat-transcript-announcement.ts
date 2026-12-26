import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { splitMediaOutput } from "../../../../../src/media/parse-output.js";
import { isAssistantTextContentBlockType } from "../../../../../src/shared/chat-message-content.js";
import type { readModelFallbackNotice } from "../../../../../src/shared/model-fallback-notice.js";
import { t } from "../../../i18n/index.ts";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import { registerChatMediaEnglish } from "../../../i18n/locales/en-chat-media.ts";
import { registerChatMessageMetadataEnglish } from "../../../i18n/locales/en-chat-message-metadata.ts";
import { resolveMessageDisplayMarkdown } from "../../../lib/chat/message-display.ts";
import {
  extractText,
  extractTextCached,
  projectChatMessageForDisplay,
} from "../../../lib/chat/message-extract.ts";
import { normalizeMessage } from "../../../lib/chat/message-normalizer.ts";
import { stripThinkingTags } from "../../../lib/strip-thinking-tags.ts";
import { chatItemGroups } from "../chat-agent-run-grouping.ts";
import { nativeHistoryMessagePosition } from "../chat-history-pagination.ts";
import type { SystemEventRenderItem } from "../chat-system-event-grouping.ts";
import { transcriptMessageSourceKey } from "../chat-thread-item-identity.ts";
import {
  isSessionActivityGroup,
  isInterSessionMessage,
  readInterSessionSummary,
} from "../chat-turn-boundary.ts";
import { readAsyncQuestions } from "./chat-async-question-content.ts";
import { attachmentFailureReason } from "./chat-message-attachment-status.ts";
import { rendersMediaInOrder } from "./chat-message-bubble-presentation.ts";
import { isLocalAssistantAttachmentSource } from "./chat-message-local-media.ts";
import { projectMessageMedia } from "./chat-message-media-projection.ts";
import type { AssistantAttachmentItem, ImageBlock } from "./chat-message-media.ts";
import { transcriptImageName } from "./chat-transcript-attachments.ts";

registerChatComposerEnglish();

registerChatMediaEnglish();

registerChatMessageMetadataEnglish();

type AttachmentFailureCode = Extract<
  AssistantAttachmentItem,
  { type: "attachment_error" }
>["attachment"]["code"];

type AttachmentFailureCue = {
  key: string;
  label: string;
  code: AttachmentFailureCode;
};

type DeliveredAttachmentCue =
  | { key: string; kind: "named"; label: string }
  | { key: "\0generic:image"; kind: "generic-image" }
  | { key: "\0generic:file"; kind: "generic-file" };

type AnnouncementPart = {
  key: string;
  text: string;
  source?: unknown;
  structured?: boolean;
  prose?: string;
  failures?: readonly AttachmentFailureCue[];
  deliveredAttachments?: readonly DeliveredAttachmentCue[];
  progressAttachments?: readonly AnnouncementPart[];
  resolveProgressAttachments?: () => readonly AnnouncementPart[];
};

type AssistantAnnouncement = {
  text: string;
  prose: string;
  failures: readonly AttachmentFailureCue[];
  deliveredAttachments: readonly DeliveredAttachmentCue[];
};

type CueSnapshot = {
  failures: readonly string[];
  delivered: readonly string[];
  proseMarker: string;
};

type ReplyReceipt = {
  failures: readonly string[];
  delivered: readonly string[];
  proseAnnounced: boolean;
  lastSnapshot?: CueSnapshot;
};

export type TranscriptAnnouncement = {
  reply: AnnouncementPart | null;
  fallback?: AnnouncementPart & { source: unknown };
  messages: readonly unknown[];
  attempt?: { runId: string; model: string; text: string };
  saved?: ReturnType<typeof readModelFallbackNotice>;
};

type ChatRenderItem = SystemEventRenderItem;
const ANNOUNCEMENT_MAX_CHARS = 500;
const MIN_USABLE_CAPTION = 32;
const MIN_LONG_PROSE_EXCERPT = 8;
const MIN_USABLE_LABEL = 24;
const MIN_CAPTION_BUDGET = 64;
const MAX_TRACKED_REPLY_RECEIPTS = 64;

const LEGACY_MEDIA_ROUTE_RE = /^\/media\/[^/?#]+(?:[?#].*)?$/u;

type MediaAnnouncementSummary = {
  failures: AttachmentFailureCue[];
  delivered: DeliveredAttachmentCue[];
  hasPendingLocal: boolean;
};

const mediaAnnouncementsCache = new WeakMap<object, MediaAnnouncementSummary>();
const settledGroupProgressCache = new WeakMap<object, readonly AnnouncementPart[]>();

function formatAttachmentFailure(failure: AttachmentFailureCue): string {
  return `${failure.label}: ${t("chat.attachments.notSent")}. ${attachmentFailureReason(failure.code)}`;
}

function failureKeys(failures: readonly AttachmentFailureCue[] | undefined): string[] {
  return failures?.length ? failures.map((failure) => failure.key) : [];
}

function formatDeliveredAttachment(cue: DeliveredAttachmentCue): string {
  if (cue.kind === "named") {
    return cue.label;
  }
  return cue.kind === "generic-image"
    ? t("chat.imageLightbox.untitled")
    : t("chat.attachments.attachedFile");
}

function deliveredKeys(delivered: readonly DeliveredAttachmentCue[] | undefined): string[] {
  return delivered?.length ? delivered.map((cue) => cue.key) : [];
}

function minProseBudgetFor(prose: string): number {
  return prose.length <= MIN_USABLE_CAPTION
    ? prose.length
    : Math.min(prose.length, MIN_LONG_PROSE_EXCERPT);
}

function stripMediaDirectiveText(text: string): string {
  return splitMediaOutput(text, { extractAudioDirectives: false }).text.trim();
}

function streamAnnouncementText(text: string): string {
  return stripMediaDirectiveText(stripThinkingTags(text));
}

function stripAssistantMediaDirectivesPerBlock(message: unknown): {
  sanitized: unknown;
  strippedDirective: boolean;
} {
  const projected = projectChatMessageForDisplay(message);
  const record = asOptionalRecord(projected);
  if (
    !record ||
    record.role !== "assistant" ||
    asOptionalRecord(record["__openclaw"])?.catalogSource === true
  ) {
    return { sanitized: projected, strippedDirective: false };
  }
  let strippedDirective = false;
  const stripBlock = (text: string): string => {
    const parsed = splitMediaOutput(text, { extractAudioDirectives: false });
    if ((parsed.mediaUrls?.length ?? 0) > 0 || (parsed.rejectedMediaCount ?? 0) > 0) {
      strippedDirective = true;
    }
    return parsed.text;
  };
  let changed = false;
  let contentChanged = false;
  const rawContentBlocks: string[] = [];
  let nextContent = record.content;
  if (typeof record.content === "string") {
    const stripped = stripBlock(record.content);
    if (stripped !== record.content) {
      nextContent = stripped;
      changed = true;
    }
  } else if (Array.isArray(record.content)) {
    const mapped = record.content.map((item) => {
      const block = asOptionalRecord(item);
      if (block && isAssistantTextContentBlockType(block.type) && typeof block.text === "string") {
        rawContentBlocks.push(block.text);
        const stripped = stripBlock(block.text);
        if (stripped !== block.text) {
          contentChanged = true;
          return { ...block, text: stripped };
        }
      }
      return item;
    });
    if (contentChanged) {
      nextContent = mapped;
      changed = true;
    }
  }
  let nextText: unknown = record.text;
  if (typeof record.text === "string") {
    const rawJoined = rawContentBlocks.join("\n");
    const mirrorsContent =
      contentChanged && (record.text === rawJoined || record.text.trim() === rawJoined.trim());
    if (mirrorsContent) {
      nextText = undefined;
      changed = true;
    } else {
      const stripped = stripBlock(record.text);
      const hasContentFallback =
        Array.isArray(record.content) ||
        (typeof record.content === "string" && record.content.trim().length > 0);
      const resolvedText = !stripped.trim() && hasContentFallback ? undefined : stripped;
      if (resolvedText !== record.text) {
        nextText = resolvedText;
        changed = true;
      }
    }
  }
  return {
    sanitized: changed ? { ...record, text: nextText, content: nextContent } : projected,
    strippedDirective,
  };
}

function isDeliveredAttachmentSource(url: string | undefined): boolean {
  if (!url) {
    return true;
  }
  const trimmed = url.trim();
  if (trimmed.startsWith("/media/")) {
    return LEGACY_MEDIA_ROUTE_RE.test(trimmed);
  }
  return !isLocalAssistantAttachmentSource(trimmed);
}

function assistantMessageMediaAnnouncements(message: unknown): MediaAnnouncementSummary {
  if (message && typeof message === "object") {
    const cached = mediaAnnouncementsCache.get(message);
    if (cached) {
      return cached;
    }
  }
  const normalized = normalizeMessage(message);
  const media = projectMessageMedia(message, normalized.content);
  const markdown = resolveMessageDisplayMarkdown(message, normalized).trim() || null;
  const renderInOrder = rendersMediaInOrder({
    role: normalized.role.toLowerCase(),
    markdown,
    asyncQuestions: Boolean(readAsyncQuestions(message)),
    orderedContent: media.orderedContent,
  });
  const failures: AttachmentFailureCue[] = [];
  const delivered: DeliveredAttachmentCue[] = [];
  let hasPendingLocal = false;
  const pushImage = (image: ImageBlock) => {
    if (!isDeliveredAttachmentSource(image.url)) {
      hasPendingLocal = true;
      return;
    }
    const explicitLabel = (
      transcriptImageName(image) ??
      image.alt?.trim() ??
      image.fileName?.trim() ??
      ""
    ).trim();
    delivered.push(
      explicitLabel
        ? { key: `named:${explicitLabel}`, kind: "named", label: explicitLabel }
        : { key: "\0generic:image", kind: "generic-image" },
    );
  };
  const pushAttachment = (item: AssistantAttachmentItem) => {
    if (item.type === "attachment_error") {
      failures.push({
        key: `${item.attachment.label}\0${item.attachment.code}`,
        label: item.attachment.label,
        code: item.attachment.code,
      });
      return;
    }
    if (!isDeliveredAttachmentSource(item.attachment.url)) {
      hasPendingLocal = true;
      return;
    }
    const explicitLabel = item.attachment.label.trim();
    delivered.push(
      explicitLabel
        ? { key: `named:${explicitLabel}`, kind: "named", label: explicitLabel }
        : { key: "\0generic:file", kind: "generic-file" },
    );
  };
  if (renderInOrder) {
    for (const image of media.supplementalImages) {
      pushImage(image);
    }
    for (const item of media.supplementalAttachments) {
      pushAttachment(item);
    }
    for (const part of media.orderedContent) {
      if (part.type === "image") {
        pushImage(part.image);
      } else if (part.type === "attachment" || part.type === "attachment_error") {
        pushAttachment(part);
      }
    }
  } else {
    for (const image of media.images) {
      pushImage(image);
    }
    for (const item of media.attachments) {
      pushAttachment(item);
    }
  }
  const result = { failures, delivered, hasPendingLocal };
  if (message && typeof message === "object") {
    mediaAnnouncementsCache.set(message, result);
  }
  return result;
}

function composeAssistantAnnouncement(
  failures: readonly AttachmentFailureCue[],
  delivered: readonly DeliveredAttachmentCue[],
  prose: string,
  maxChars = ANNOUNCEMENT_MAX_CHARS,
): {
  text: string;
  announcedFailures: string[];
  announcedDelivered: string[];
  announcedProse: boolean;
} {
  const announcedFailures: string[] = [];
  let failureText = "";
  let remaining = maxChars;
  for (const failure of failures) {
    const formatted = formatAttachmentFailure(failure);
    const sep = failureText ? 1 : 0;
    if (formatted.length + sep <= remaining) {
      failureText = failureText ? `${failureText} ${formatted}` : formatted;
      announcedFailures.push(failure.key);
      remaining -= formatted.length + sep;
    } else {
      const budget = remaining - sep;
      if (budget > 0) {
        const excerpt = truncateUtf16Safe(formatted, budget);
        if (excerpt) {
          failureText = failureText ? `${failureText} ${excerpt}` : excerpt;
          if (!announcedFailures.length && formatted.length > ANNOUNCEMENT_MAX_CHARS) {
            announcedFailures.push(failure.key);
          }
          remaining = 0;
        }
      }
      break;
    }
  }

  const announcedDelivered: string[] = [];
  let deliveredText = "";
  if (delivered.length > 0 && remaining > 0) {
    const formattedDelivered = delivered.map((cue) => ({
      cue,
      label: formatDeliveredAttachment(cue),
    }));
    if (prose) {
      const firstSep = failureText ? 1 : 0;
      const minUsableCaption = Math.min(prose.length, MIN_USABLE_CAPTION);
      const firstFitIndex = formattedDelivered.findIndex(
        ({ label }) => label.length + firstSep + 1 + minUsableCaption <= remaining,
      );
      if (firstFitIndex >= 0) {
        const firstFit = formattedDelivered[firstFitIndex]!;
        const afterFirst = remaining - firstFit.label.length - firstSep;
        const captionFloor = Math.min(prose.length, MIN_CAPTION_BUDGET, afterFirst - 1);
        let extraBudget = Math.max(0, afterFirst - (captionFloor + 1));
        const selected = new Set<number>([firstFitIndex]);
        for (let i = 0; i < formattedDelivered.length; i += 1) {
          if (i === firstFitIndex) {
            continue;
          }
          const { label } = formattedDelivered[i]!;
          if (label.length + 1 <= extraBudget) {
            selected.add(i);
            extraBudget -= label.length + 1;
          }
        }
        for (let i = 0; i < formattedDelivered.length; i += 1) {
          if (selected.has(i)) {
            const { cue, label } = formattedDelivered[i]!;
            deliveredText = deliveredText ? `${deliveredText} ${label}` : label;
            announcedDelivered.push(cue.key);
          }
        }
      } else {
        const first = formattedDelivered[0];
        if (
          first &&
          (first.label.length > ANNOUNCEMENT_MAX_CHARS || remaining === ANNOUNCEMENT_MAX_CHARS) &&
          remaining >= firstSep + 3
        ) {
          const captionBudget = Math.min(
            prose.length,
            MIN_CAPTION_BUDGET,
            remaining - firstSep - 2,
          );
          const filenameBudget = remaining - firstSep - captionBudget - 1;
          if (filenameBudget >= MIN_USABLE_LABEL) {
            const excerpt = truncateUtf16Safe(first.label, filenameBudget);
            if (excerpt) {
              deliveredText = excerpt;
              announcedDelivered.push(first.cue.key);
            }
          }
        }
      }
    } else {
      let deliveredRemaining = remaining;
      for (const { cue, label } of formattedDelivered) {
        const sep = failureText || deliveredText ? 1 : 0;
        if (label.length + sep <= deliveredRemaining) {
          deliveredText = deliveredText ? `${deliveredText} ${label}` : label;
          announcedDelivered.push(cue.key);
          deliveredRemaining -= label.length + sep;
        }
      }
      if (!failureText && !deliveredText && deliveredRemaining >= MIN_USABLE_LABEL) {
        const first = formattedDelivered[0];
        if (first && first.label.length > ANNOUNCEMENT_MAX_CHARS) {
          const excerpt = truncateUtf16Safe(first.label, deliveredRemaining);
          if (excerpt) {
            deliveredText = excerpt;
            announcedDelivered.push(first.cue.key);
          }
        }
      }
    }
  }

  if (deliveredText) {
    remaining -= deliveredText.length + (failureText ? 1 : 0);
  }
  let proseText = "";
  if (prose) {
    const sep = failureText || deliveredText ? 1 : 0;
    const proseBudget = remaining - sep;
    if (proseBudget >= minProseBudgetFor(prose) && proseBudget > 0) {
      proseText = truncateUtf16Safe(prose, proseBudget);
    }
  }

  const text = [failureText, proseText, deliveredText].filter(Boolean).join(" ");
  return {
    text,
    announcedFailures,
    announcedDelivered,
    announcedProse: Boolean(proseText),
  };
}

function assistantMessageAttachmentAnnouncement(message: unknown): {
  announcement: AssistantAnnouncement | null;
  pendingMedia: boolean;
} {
  const { failures, delivered, hasPendingLocal } = assistantMessageMediaAnnouncements(message);
  const composed = composeAssistantAnnouncement(failures, delivered, "");
  return {
    announcement: composed.text
      ? {
          text: composed.text,
          prose: "",
          failures,
          deliveredAttachments: delivered,
        }
      : null,
    pendingMedia: hasPendingLocal,
  };
}

function assistantMessageAnnouncement(message: unknown): {
  announcement: AssistantAnnouncement | null;
  pendingMedia: boolean;
} {
  const { sanitized, strippedDirective } = stripAssistantMediaDirectivesPerBlock(message);
  const prose =
    (sanitized === message ? extractTextCached(message) : extractText(sanitized))?.trim() ?? "";
  const { failures, delivered, hasPendingLocal } = assistantMessageMediaAnnouncements(message);
  const composed = composeAssistantAnnouncement(failures, delivered, prose);
  return {
    announcement: composed.text
      ? {
          text: composed.text,
          prose,
          failures,
          deliveredAttachments: delivered,
        }
      : null,
    pendingMedia: strippedDirective || hasPendingLocal,
  };
}

function collectRunProgressAttachments(
  item: Extract<ChatRenderItem, { kind: "agent-run-frame" }>,
  inherited: (message: unknown) => boolean | undefined,
  excludeKey?: string,
): AnnouncementPart[] {
  const results: AnnouncementPart[] = [];
  for (const part of item.parts) {
    if (part.kind === "stream-run") {
      continue;
    }
    for (const group of chatItemGroups(part)) {
      if (inherited(group.messages.at(-1)?.message) || group.role.toLowerCase() !== "assistant") {
        continue;
      }
      let cached = settledGroupProgressCache.get(group);
      if (!cached) {
        const groupParts: AnnouncementPart[] = [];
        for (const source of group.messages) {
          const resolved = assistantMessageAttachmentAnnouncement(source.message);
          if (resolved.announcement) {
            groupParts.push({
              key: source.key ?? group.key,
              text: truncateUtf16Safe(resolved.announcement.text, ANNOUNCEMENT_MAX_CHARS),
              source: source.message,
              structured: true,
              failures: resolved.announcement.failures,
              deliveredAttachments: resolved.announcement.deliveredAttachments,
            });
          }
        }
        cached = groupParts;
        settledGroupProgressCache.set(group, cached);
      }
      for (const entry of cached) {
        if (entry.key !== excludeKey) {
          results.push(entry);
        }
      }
    }
  }
  return results;
}

export function latestTranscriptAnnouncement(
  items: readonly ChatRenderItem[],
  liveItem?: ChatRenderItem,
  sideChat = false,
): AnnouncementPart | null {
  const inherited = (message: unknown) =>
    sideChat && nativeHistoryMessagePosition(message)?.inherited;
  const announcement = (
    key: string,
    text: string,
    details?: Pick<
      AnnouncementPart,
      | "source"
      | "structured"
      | "prose"
      | "failures"
      | "deliveredAttachments"
      | "progressAttachments"
    >,
  ): AnnouncementPart => ({
    key,
    text: truncateUtf16Safe(text, ANNOUNCEMENT_MAX_CHARS),
    ...(details?.source !== undefined ? { source: details.source } : {}),
    ...(details?.structured ? { structured: true } : {}),
    ...(details?.prose ? { prose: details.prose } : {}),
    ...(details?.failures?.length ? { failures: details.failures } : {}),
    ...(details?.deliveredAttachments?.length
      ? { deliveredAttachments: details.deliveredAttachments }
      : {}),
    ...(details?.progressAttachments?.length
      ? { progressAttachments: details.progressAttachments }
      : {}),
  });
  for (let itemIndex = items.length - 1; itemIndex >= 0; itemIndex -= 1) {
    const base = items[itemIndex];
    const item = base?.key === liveItem?.key ? liveItem : base;
    if (!item) {
      continue;
    }
    const isActiveRunFrame =
      item.kind === "agent-run-frame" &&
      item.outcome.kind !== "completed" &&
      item.outcome.kind !== "failed";
    const attachProgress = (part: AnnouncementPart): AnnouncementPart => {
      if (item.kind !== "agent-run-frame" || item.outcome.kind === "failed") {
        return part;
      }
      return {
        ...part,
        resolveProgressAttachments: () => collectRunProgressAttachments(item, inherited, part.key),
      };
    };
    const fallbackProgressOnly = (): AnnouncementPart | null => {
      if (item.kind !== "agent-run-frame" || item.outcome.kind === "failed") {
        return null;
      }
      const progressAttachments = collectRunProgressAttachments(item, inherited);
      const lastProgress = progressAttachments.at(-1);
      if (!lastProgress) {
        return null;
      }
      return {
        ...lastProgress,
        ...(progressAttachments.length > 1
          ? { progressAttachments: progressAttachments.slice(0, -1) }
          : {}),
      };
    };
    let resolveMessage = assistantMessageAnnouncement;
    if (item.kind === "agent-run-frame") {
      if (item.outcome.kind === "completed") {
        const owner = item.outcome.actionOwner;
        if (owner && inherited(owner.message)) {
          return null;
        }
        const resolved = owner ? assistantMessageAnnouncement(owner.message) : null;
        if (owner && resolved?.announcement) {
          return attachProgress(
            announcement(owner.key, resolved.announcement.text, {
              source: owner.message,
              structured: true,
              ...resolved.announcement,
            }),
          );
        }
        if (resolved?.pendingMedia) {
          return fallbackProgressOnly();
        }
        resolveMessage = assistantMessageAttachmentAnnouncement;
      }
      if (item.outcome.kind === "failed") {
        continue;
      }
    }
    for (const part of item.kind === "agent-run-frame" ? item.parts.toReversed() : [item]) {
      if (part.kind === "stream-run") {
        if (isActiveRunFrame) {
          for (let index = part.parts.length - 1; index >= 0; index -= 1) {
            const streamPart = part.parts[index];
            if (streamPart?.kind !== "stream" || !streamPart.text.trim()) {
              continue;
            }
            const text = streamAnnouncementText(streamPart.text);
            if (text) {
              return attachProgress(
                announcement(streamPart.key, text, {
                  structured: true,
                  prose: text,
                }),
              );
            }
            return fallbackProgressOnly();
          }
        }
        continue;
      }
      for (const group of chatItemGroups(part).toReversed()) {
        if (inherited(group.messages.at(-1)?.message)) {
          return null;
        }
        if (isSessionActivityGroup(group) && isInterSessionMessage(group.messages[0]?.message)) {
          const source = group.messages.at(-1);
          const text =
            readInterSessionSummary(source?.message) ?? extractTextCached(source?.message);
          if (source && text) {
            return attachProgress(announcement(source.key, text, { source: source.message }));
          }
        }
        if (isSessionActivityGroup(group)) {
          const count = group.messages.length;
          const source = group.senderSession?.label ?? group.senderSession?.sessionKey;
          const label = t(
            source
              ? count === 1
                ? "chat.messages.interSessionUpdateFrom"
                : "chat.messages.interSessionUpdatesFrom"
              : count === 1
                ? "chat.messages.interSessionUpdate"
                : "chat.messages.interSessionUpdates",
            { count: String(count) },
          );
          return attachProgress(
            announcement(
              group.messages.at(-1)?.key ?? group.key,
              source ? `${label} ${source}` : label,
              { source: group.messages.at(-1)?.message },
            ),
          );
        }
        if (group.role.toLowerCase() !== "assistant") {
          continue;
        }
        for (let index = group.messages.length - 1; index >= 0; index -= 1) {
          const source = group.messages[index];
          const resolved = resolveMessage(source?.message);
          if (resolved.announcement) {
            return attachProgress(
              announcement(source?.key ?? group.key, resolved.announcement.text, {
                source: source?.message,
                structured: true,
                ...resolved.announcement,
              }),
            );
          }
          if (resolved.pendingMedia) {
            return fallbackProgressOnly();
          }
        }
      }
    }
  }
  return null;
}

function newlyDeliveredAttachments(
  previous: readonly string[],
  current: readonly DeliveredAttachmentCue[] | undefined,
): DeliveredAttachmentCue[] {
  if (!current?.length) {
    return [];
  }
  const remaining = [...previous];
  const added: DeliveredAttachmentCue[] = [];
  for (const cue of current) {
    const index = remaining.indexOf(cue.key);
    if (index >= 0) {
      remaining.splice(index, 1);
    } else {
      added.push(cue);
    }
  }
  return added;
}

function newlyAddedFailures(
  previous: Pick<ReplyReceipt, "failures">,
  current: readonly AttachmentFailureCue[] | undefined,
): AttachmentFailureCue[] {
  if (!current?.length) {
    return [];
  }
  const remainingSpoken = [...previous.failures];
  const added: AttachmentFailureCue[] = [];
  for (const failure of current) {
    const spokenIndex = remainingSpoken.indexOf(failure.key);
    if (spokenIndex >= 0) {
      remainingSpoken.splice(spokenIndex, 1);
    } else {
      added.push(failure);
    }
  }
  return added;
}

function sourceIndex(messages: readonly unknown[], source: unknown): number {
  const index = messages.indexOf(source);
  if (index >= 0) {
    return index;
  }
  const key = transcriptMessageSourceKey(source);
  return key === null
    ? -1
    : messages.findIndex((message) => transcriptMessageSourceKey(message) === key);
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function compactTextFingerprint(text: string): string {
  if (!text) {
    return "";
  }
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${text.length}:${(hash >>> 0).toString(16)}`;
}

function cueSnapshotForReply(reply: AnnouncementPart): CueSnapshot {
  return {
    failures: failureKeys(reply.failures),
    delivered: deliveredKeys(reply.deliveredAttachments),
    proseMarker: compactTextFingerprint(reply.prose ?? ""),
  };
}

function sameCueSnapshot(previous: CueSnapshot | undefined, reply: AnnouncementPart): boolean {
  if (!previous) {
    return false;
  }
  return (
    previous.proseMarker === compactTextFingerprint(reply.prose ?? "") &&
    sameStringList(previous.failures, failureKeys(reply.failures)) &&
    sameStringList(previous.delivered, deliveredKeys(reply.deliveredAttachments))
  );
}

function sourceIndexByKey(messages: readonly unknown[], sourceKey: string): number {
  return messages.findIndex((message) => transcriptMessageSourceKey(message) === sourceKey);
}

type PendingPartDelta = {
  part: AnnouncementPart;
  isPrimary: boolean;
  previous: ReplyReceipt | undefined;
  snapshot: CueSnapshot;
  deltaFailures: readonly AttachmentFailureCue[];
  deltaDelivered: readonly DeliveredAttachmentCue[];
  deltaProse: string;
  spokenFailures: string[];
  spokenDelivered: string[];
  spokenProse: boolean;
  emitted: boolean;
};

export class TranscriptAnnouncementState {
  private initialized = false;
  private replyReceipts = new Map<string, ReplyReceipt>();
  private savedHistoryTailKey: string | null = null;
  private deferredHistoryBaselines = new Map<string, unknown>();
  private fallbackKey?: string;
  private pendingAttempts?: { runId: string; models: Set<string> };
  private lastMessage: unknown;
  current: { text: string } | null = null;

  private seedSavedHistoryBaselines(messages: readonly unknown[]): void {
    this.deferredHistoryBaselines.clear();
    const tail = messages.at(-1);
    this.savedHistoryTailKey = tail ? transcriptMessageSourceKey(tail) : null;
    const start = Math.max(0, messages.length - MAX_TRACKED_REPLY_RECEIPTS);
    for (let i = start; i < messages.length; i += 1) {
      const message = messages[i];
      if (asOptionalRecord(message)?.role !== "assistant") {
        continue;
      }
      const sourceKey = transcriptMessageSourceKey(message);
      if (!sourceKey) {
        continue;
      }
      this.deferredHistoryBaselines.set(sourceKey, message);
    }
  }

  private recordReceipt(key: string, receipt: ReplyReceipt): void {
    this.replyReceipts.delete(key);
    this.replyReceipts.set(key, receipt);
    if (this.replyReceipts.size > MAX_TRACKED_REPLY_RECEIPTS) {
      const oldest = this.replyReceipts.keys().next().value;
      if (oldest !== undefined) {
        this.replyReceipts.delete(oldest);
      }
    }
  }

  sync(announcement: TranscriptAnnouncement | null, announce: boolean): void {
    if (!announce && !this.initialized) {
      return;
    }
    const previousTail = this.lastMessage;
    const messages = announcement?.messages ?? [];
    this.lastMessage = messages.at(-1);
    const reply = announcement?.reply;
    const fallback = announcement?.fallback;
    if (
      this.savedHistoryTailKey !== null &&
      sourceIndexByKey(messages, this.savedHistoryTailKey) < 0
    ) {
      this.deferredHistoryBaselines.clear();
      this.savedHistoryTailKey = null;
    }
    if (!this.initialized || !announce) {
      if (!this.initialized || this.savedHistoryTailKey === null) {
        this.seedSavedHistoryBaselines(messages);
      }
      this.initialized = true;
      const seedQuietPart = (part: AnnouncementPart) => {
        if (part.source !== undefined) {
          const sourceKey = transcriptMessageSourceKey(part.source);
          if (sourceKey) {
            this.deferredHistoryBaselines.delete(sourceKey);
          }
        }
        if (!this.replyReceipts.has(part.key)) {
          this.recordReceipt(part.key, {
            failures: failureKeys(part.failures),
            delivered: deliveredKeys(part.deliveredAttachments),
            proseAnnounced: Boolean(part.prose || !part.structured),
            lastSnapshot: cueSnapshotForReply(part),
          });
        }
      };
      if (reply) {
        seedQuietPart(reply);
        for (const progress of reply.progressAttachments ?? []) {
          seedQuietPart(progress);
        }
      }
      this.fallbackKey = fallback?.key;
      this.current = null;
      return;
    }
    if (fallback && previousTail !== undefined && fallback.key !== this.fallbackKey) {
      const boundary = sourceIndex(messages, previousTail);
      const position = boundary >= 0 ? sourceIndex(messages, fallback.source) : -1;
      if (position >= 0 && position <= boundary) {
        this.fallbackKey = fallback.key;
      }
    }

    const resolvePrevious = (part: AnnouncementPart): ReplyReceipt | undefined => {
      let previous = this.replyReceipts.get(part.key);
      if (!previous && part.source !== undefined) {
        const replySourceKey = transcriptMessageSourceKey(part.source);
        const deferredSource = replySourceKey
          ? this.deferredHistoryBaselines.get(replySourceKey)
          : undefined;
        if (deferredSource !== undefined) {
          this.deferredHistoryBaselines.delete(replySourceKey!);
          if (deferredSource === part.source) {
            previous = {
              failures: failureKeys(part.failures),
              delivered: deliveredKeys(part.deliveredAttachments),
              proseAnnounced: Boolean(part.prose || !part.structured),
              lastSnapshot: cueSnapshotForReply(part),
            };
          } else {
            const resolved = assistantMessageAnnouncement(deferredSource).announcement;
            const failures = failureKeys(resolved?.failures);
            const delivered = deliveredKeys(resolved?.deliveredAttachments);
            const prose = resolved?.prose ?? "";
            previous = {
              failures,
              delivered,
              proseAnnounced: Boolean(prose),
              lastSnapshot: {
                failures,
                delivered,
                proseMarker: compactTextFingerprint(prose),
              },
            };
          }
          this.recordReceipt(part.key, previous);
        } else if (this.savedHistoryTailKey !== null) {
          const boundary = sourceIndexByKey(messages, this.savedHistoryTailKey);
          const position = boundary >= 0 ? sourceIndex(messages, part.source) : -1;
          if (position >= 0 && position <= boundary) {
            previous = {
              failures: failureKeys(part.failures),
              delivered: deliveredKeys(part.deliveredAttachments),
              proseAnnounced: Boolean(part.prose || !part.structured),
              lastSnapshot: cueSnapshotForReply(part),
            };
            this.recordReceipt(part.key, previous);
          }
        }
      }
      return previous;
    };

    const candidates: PendingPartDelta[] = [];
    if (reply) {
      const progressParts = reply.progressAttachments ?? reply.resolveProgressAttachments?.() ?? [];
      const orderedParts: Array<{ part: AnnouncementPart; isPrimary: boolean }> = [
        { part: reply, isPrimary: true },
        ...progressParts.map((part) => ({ part, isPrimary: false })),
      ];
      for (const { part, isPrimary } of orderedParts) {
        const previous = resolvePrevious(part);
        const snapshot = cueSnapshotForReply(part);
        if (part.structured) {
          if (previous && sameCueSnapshot(previous.lastSnapshot, part)) {
            continue;
          }
          const deltaFailures = previous
            ? newlyAddedFailures(previous, part.failures)
            : (part.failures ?? []);
          const deltaDelivered = previous
            ? newlyDeliveredAttachments(previous.delivered, part.deliveredAttachments)
            : (part.deliveredAttachments ?? []);
          const deltaProse = !previous?.proseAnnounced && part.prose ? part.prose : "";
          if (deltaFailures.length === 0 && deltaDelivered.length === 0 && !deltaProse) {
            if (previous) {
              this.recordReceipt(part.key, { ...previous, lastSnapshot: snapshot });
            }
            continue;
          }
          candidates.push({
            part,
            isPrimary,
            previous,
            snapshot,
            deltaFailures,
            deltaDelivered,
            deltaProse,
            spokenFailures: [],
            spokenDelivered: [],
            spokenProse: false,
            emitted: false,
          });
        } else if (!previous) {
          candidates.push({
            part,
            isPrimary,
            previous,
            snapshot,
            deltaFailures: [],
            deltaDelivered: [],
            deltaProse: part.text,
            spokenFailures: [],
            spokenDelivered: [],
            spokenProse: false,
            emitted: false,
          });
        }
      }
    }

    const segments: string[] = [];
    let replyBudget = ANNOUNCEMENT_MAX_CHARS;
    const appendSegment = (text: string) => {
      if (!text) {
        return;
      }
      const sep = segments.length > 0 ? 1 : 0;
      segments.push(text);
      replyBudget -= text.length + sep;
    };

    // Tier 1: Named failures across primary reply and all progress rows first (#132102).
    let failureTierExhausted = false;
    for (const candidate of candidates) {
      if (failureTierExhausted || candidate.deltaFailures.length === 0) {
        continue;
      }
      for (const failure of candidate.deltaFailures) {
        const formatted = formatAttachmentFailure(failure);
        const sep = segments.length > 0 ? 1 : 0;
        const available = replyBudget - sep;
        if (available <= 0) {
          failureTierExhausted = true;
          break;
        }
        if (formatted.length <= available) {
          appendSegment(formatted);
          candidate.spokenFailures.push(failure.key);
          candidate.emitted = true;
        } else {
          const excerpt = truncateUtf16Safe(formatted, available);
          if (excerpt) {
            appendSegment(excerpt);
            candidate.emitted = true;
            if (!candidate.spokenFailures.length && formatted.length > ANNOUNCEMENT_MAX_CHARS) {
              candidate.spokenFailures.push(failure.key);
            }
          }
          replyBudget = 0;
          failureTierExhausted = true;
          break;
        }
      }
    }

    // Tier 2: Primary reply prose and primary delivered attachments.
    const primary = candidates.find((candidate) => candidate.isPrimary);
    if (primary && (primary.deltaDelivered.length > 0 || primary.deltaProse)) {
      const sep = segments.length > 0 ? 1 : 0;
      const available = replyBudget - sep;
      if (available > 0) {
        if (primary.part.structured) {
          const composed = composeAssistantAnnouncement(
            [],
            primary.deltaDelivered,
            primary.deltaProse,
            available,
          );
          if (composed.text) {
            appendSegment(composed.text);
            primary.spokenDelivered.push(...composed.announcedDelivered);
            primary.spokenProse = composed.announcedProse;
            primary.emitted = true;
          }
        } else if (available >= minProseBudgetFor(primary.deltaProse)) {
          const excerpt = truncateUtf16Safe(primary.deltaProse, available);
          if (excerpt) {
            appendSegment(excerpt);
            primary.spokenProse = true;
            primary.emitted = true;
          }
        }
      }
    }

    // Tier 3: Optional delivered attachments from progress rows.
    for (const candidate of candidates) {
      if (candidate.isPrimary || candidate.deltaDelivered.length === 0) {
        continue;
      }
      const sep = segments.length > 0 ? 1 : 0;
      const available = replyBudget - sep;
      if (available <= 0) {
        break;
      }
      const composed = composeAssistantAnnouncement([], candidate.deltaDelivered, "", available);
      if (composed.text) {
        appendSegment(composed.text);
        candidate.spokenDelivered.push(...composed.announcedDelivered);
        candidate.emitted = true;
      }
    }

    const newReplyText = segments.join(" ");
    const otherPartsUsedBudget = candidates.filter((candidate) => candidate.emitted).length > 1;

    const attempt = announcement?.attempt;
    const saved = announcement?.saved;
    const newFallback = fallback && fallback.key !== this.fallbackKey;
    let alreadyAnnounced = false;
    if (newFallback) {
      this.fallbackKey = fallback.key;
      if (saved && this.pendingAttempts?.runId === saved.runId) {
        if (saved.phase === "restored") {
          this.pendingAttempts.models.delete(saved.fromModel);
          alreadyAnnounced = attempt !== undefined;
        } else {
          alreadyAnnounced = this.pendingAttempts.models.delete(saved.toModel);
        }
      }
    }
    const newAttempt =
      attempt &&
      (attempt.runId !== this.pendingAttempts?.runId ||
        !this.pendingAttempts.models.has(attempt.model));
    if (newAttempt) {
      if (this.pendingAttempts?.runId !== attempt.runId) {
        this.pendingAttempts = { runId: attempt.runId, models: new Set() };
      }
      this.pendingAttempts.models.add(attempt.model);
    }
    if (newReplyText || newAttempt || (newFallback && !alreadyAnnounced)) {
      for (const candidate of candidates) {
        if (!candidate.emitted) {
          continue;
        }
        const allDeltasSpoken =
          candidate.spokenFailures.length === candidate.deltaFailures.length &&
          candidate.spokenDelivered.length === candidate.deltaDelivered.length &&
          (!candidate.deltaProse || candidate.spokenProse);
        this.recordReceipt(candidate.part.key, {
          failures: [...(candidate.previous?.failures ?? []), ...candidate.spokenFailures],
          delivered: [...(candidate.previous?.delivered ?? []), ...candidate.spokenDelivered],
          proseAnnounced: Boolean(candidate.previous?.proseAnnounced || candidate.spokenProse),
          ...(allDeltasSpoken || !otherPartsUsedBudget
            ? { lastSnapshot: candidate.snapshot }
            : candidate.previous?.lastSnapshot
              ? { lastSnapshot: candidate.previous.lastSnapshot }
              : {}),
        });
      }
      const modelText = newAttempt
        ? attempt.text
        : newFallback && !alreadyAnnounced && fallback.text;
      const text = [modelText && truncateUtf16Safe(modelText, ANNOUNCEMENT_MAX_CHARS), newReplyText]
        .filter(Boolean)
        .join(" ");
      this.current = text ? { text } : null;
    }
  }
}
