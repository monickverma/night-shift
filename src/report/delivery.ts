import fs from 'node:fs';
import path from 'node:path';
import type { DeliveryConfig } from '../config.js';
import type { ShiftLogger } from '../logging/shift-logger.js';
import type {
  DeliveryBatchResult,
  DeliveryChannel,
  DeliveryChannelResult,
  LaneTaskResult,
  ShiftState,
} from '../types.js';
import { buildStandupAudioScript, renderMorningBriefingMarkdown } from './morning-briefing.js';
import { extractEmailAddress, sanitizeHeaderValue, sendSmtpMail } from './smtp-client.js';

export const ALL_DELIVERY_CHANNELS: readonly DeliveryChannel[] = ['slack', 'discord', 'email'];
const DEFAULT_RESEND_API_URL = 'https://api.resend.com/emails';
const DEFAULT_TIMEOUT_MS = 10_000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export interface SlackWebhookPayload {
  readonly text: string;
  readonly username?: string;
  readonly blocks: readonly Record<string, unknown>[];
}

export interface DiscordWebhookPayload {
  readonly username?: string;
  readonly content: string;
  readonly embeds: readonly Record<string, unknown>[];
}

export interface EmailPayload {
  readonly from: string;
  readonly to: readonly string[];
  readonly subject: string;
  readonly text: string;
  readonly html: string;
}

export interface DeliveryChannelStatus {
  readonly channel: DeliveryChannel;
  readonly enabled: boolean;
  readonly configured: boolean;
  readonly provider: string;
  readonly target: string;
}

export interface DeliveryRuntimeConfig {
  readonly enabled: boolean;
  readonly autoSendOnShiftComplete: boolean;
  readonly dashboardBaseUrl?: string;
  readonly timeoutMs: number;
  readonly slack: {
    readonly enabled: boolean;
    readonly webhookUrl?: string;
    readonly username: string;
  };
  readonly discord: {
    readonly enabled: boolean;
    readonly webhookUrl?: string;
    readonly username: string;
  };
  readonly email: {
    readonly enabled: boolean;
    readonly provider: 'resend' | 'smtp' | 'none';
    readonly from: string;
    readonly to: readonly string[];
    readonly subjectPrefix: string;
    readonly resendApiKey?: string;
    readonly smtp?: {
      readonly host: string;
      readonly port: number;
      readonly secure: boolean;
      readonly user?: string;
      readonly pass?: string;
    };
  };
}

export interface DeliverMorningBriefingOptions {
  readonly config?: DeliveryConfig;
  readonly env?: NodeJS.ProcessEnv;
  readonly channels?: readonly DeliveryChannel[];
  readonly dryRun?: boolean;
  readonly outputDir?: string;
  readonly reportUrl?: string;
  readonly logger?: ShiftLogger;
  readonly fetchImpl?: typeof fetch;
  readonly allowInsecureLocalhost?: boolean;
  readonly resendApiUrl?: string;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }
  return `${text.slice(0, Math.max(0, maxLength - 1))}…`;
}

function formatDuration(startedAt: string, endedAt?: string): string {
  const start = Date.parse(startedAt);
  const end = endedAt ? Date.parse(endedAt) : Date.now();
  const ms = Math.max(0, end - start);
  const totalSec = Math.floor(ms / 1000);
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) return `${hrs}h ${mins}m ${secs}s`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

function isTrueFlag(raw?: string): boolean {
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === 'true' || normalized === '1' || normalized === 'yes';
}

function parseRecipients(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function parsePort(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    return fallback;
  }
  return parsed;
}

export function maskWebhookUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.length <= 1) {
      return `${parsed.origin}/***`;
    }
    const visible = segments.slice(0, Math.min(2, segments.length - 1));
    return `${parsed.origin}/${visible.join('/')}/***`;
  } catch {
    return '***';
  }
}

export function maskEmailAddress(raw: string): string {
  const trimmed = raw.trim();
  const openIdx = trimmed.indexOf('<');
  const closeIdx = trimmed.indexOf('>');
  const email =
    openIdx !== -1 && closeIdx > openIdx ? trimmed.slice(openIdx + 1, closeIdx).trim() : trimmed;
  const atIdx = email.indexOf('@');
  if (atIdx <= 0) {
    return '***';
  }
  const local = email.slice(0, atIdx);
  const domain = email.slice(atIdx + 1);
  if (local.length <= 2) {
    return `${local[0]}***@${domain}`;
  }
  return `${local[0]}***${local[local.length - 1]}@${domain}`;
}

export function validateWebhookUrl(rawUrl: string, allowInsecureLocalhost = false): URL {
  const parsed = new URL(rawUrl.trim());
  if (parsed.username || parsed.password) {
    throw new Error('Webhook URL must not embed credentials.');
  }
  if (parsed.protocol === 'https:') {
    return parsed;
  }
  const isLoopbackHttp =
    allowInsecureLocalhost && parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (isLoopbackHttp) {
    return parsed;
  }
  throw new Error('Webhook URL must use HTTPS.');
}

function resolveEmailProvider(
  configuredProvider: 'auto' | 'smtp' | 'resend',
  resendApiKey: string | undefined,
  smtpHost: string | undefined,
): 'resend' | 'smtp' | 'none' {
  if (configuredProvider === 'resend') {
    return resendApiKey ? 'resend' : 'none';
  }
  if (configuredProvider === 'smtp') {
    return smtpHost ? 'smtp' : 'none';
  }
  if (resendApiKey) return 'resend';
  if (smtpHost) return 'smtp';
  return 'none';
}

export function resolveDeliveryRuntimeConfig(
  config?: DeliveryConfig,
  env: NodeJS.ProcessEnv = process.env,
): DeliveryRuntimeConfig {
  const slackWebhookUrl = (env.NIGHTSHIFT_SLACK_WEBHOOK_URL ?? env.SLACK_WEBHOOK_URL)?.trim() || undefined;
  const discordWebhookUrl = (env.NIGHTSHIFT_DISCORD_WEBHOOK_URL ?? env.DISCORD_WEBHOOK_URL)?.trim() || undefined;
  const resendApiKey = env.RESEND_API_KEY?.trim() || undefined;
  const smtpHost = env.SMTP_HOST?.trim() || undefined;
  const smtpPort = parsePort(env.SMTP_PORT, config?.email?.smtpPort ?? 587);
  const smtpSecure =
    env.SMTP_SECURE !== undefined
      ? isTrueFlag(env.SMTP_SECURE)
      : (config?.email?.smtpSecure ?? smtpPort === 465);
  const smtpUser = env.SMTP_USER?.trim() || undefined;
  const smtpPass = env.SMTP_PASS?.trim() || undefined;
  const emailTo = parseRecipients(env.NIGHTSHIFT_EMAIL_TO ?? env.EMAIL_TO);
  const emailFrom =
    (env.NIGHTSHIFT_EMAIL_FROM ?? env.SMTP_FROM ?? env.EMAIL_FROM)?.trim() ||
    config?.email?.from ||
    'Night Shift <nightshift@nightshift.local>';
  const configuredProvider = config?.email?.provider ?? 'auto';
  const emailProvider = resolveEmailProvider(configuredProvider, resendApiKey, smtpHost);
  const autoSendOnShiftComplete =
    env.NIGHTSHIFT_AUTO_DELIVER !== undefined
      ? isTrueFlag(env.NIGHTSHIFT_AUTO_DELIVER)
      : (config?.autoSendOnShiftComplete ?? false);
  const baseEnabled = config?.enabled ?? true;

  return {
    enabled: baseEnabled,
    autoSendOnShiftComplete,
    dashboardBaseUrl: config?.dashboardBaseUrl,
    timeoutMs: config?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    slack: {
      enabled: baseEnabled && (config?.slack?.enabled ?? true),
      webhookUrl: slackWebhookUrl,
      username: config?.slack?.username ?? 'Night Shift',
    },
    discord: {
      enabled: baseEnabled && (config?.discord?.enabled ?? true),
      webhookUrl: discordWebhookUrl,
      username: config?.discord?.username ?? 'Night Shift',
    },
    email: {
      enabled: baseEnabled && (config?.email?.enabled ?? true),
      provider: emailProvider,
      from: emailFrom,
      to: emailTo,
      subjectPrefix: config?.email?.subjectPrefix ?? '[Night Shift]',
      resendApiKey,
      smtp: smtpHost
        ? {
            host: smtpHost,
            port: smtpPort,
            secure: smtpSecure,
            user: smtpUser,
            pass: smtpPass,
          }
        : undefined,
    },
  };
}

export function getDeliveryChannelStatus(
  config?: DeliveryConfig,
  env: NodeJS.ProcessEnv = process.env,
): DeliveryChannelStatus[] {
  const runtime = resolveDeliveryRuntimeConfig(config, env);
  const maskedRecipients =
    runtime.email.to.length > 0 ? runtime.email.to.map(maskEmailAddress).join(', ') : 'unconfigured';

  return [
    {
      channel: 'slack',
      enabled: runtime.slack.enabled,
      configured: Boolean(runtime.slack.webhookUrl),
      provider: 'webhook',
      target: runtime.slack.webhookUrl ? maskWebhookUrl(runtime.slack.webhookUrl) : 'unconfigured',
    },
    {
      channel: 'discord',
      enabled: runtime.discord.enabled,
      configured: Boolean(runtime.discord.webhookUrl),
      provider: 'webhook',
      target: runtime.discord.webhookUrl ? maskWebhookUrl(runtime.discord.webhookUrl) : 'unconfigured',
    },
    {
      channel: 'email',
      enabled: runtime.email.enabled,
      configured: runtime.email.provider !== 'none' && runtime.email.to.length > 0,
      provider: runtime.email.provider,
      target: runtime.email.provider === 'none' ? 'unconfigured' : maskedRecipients,
    },
  ];
}

function splitTasks(state: ShiftState): {
  readonly passedTasks: readonly LaneTaskResult[];
  readonly honestTasks: readonly LaneTaskResult[];
} {
  return {
    passedTasks: state.tasks.filter((t) => t.status === 'passed'),
    honestTasks: state.tasks.filter(
      (t) => t.status === 'needs_human' || t.status === 'skipped' || t.status === 'failed',
    ),
  };
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') {
    end -= 1;
  }
  return value.slice(0, end);
}

function resolveReportLink(explicitUrl: string | undefined, dashboardBaseUrl: string | undefined): string | undefined {
  if (explicitUrl?.trim()) {
    return explicitUrl.trim();
  }
  if (dashboardBaseUrl?.trim()) {
    return `${trimTrailingSlashes(dashboardBaseUrl.trim())}/report`;
  }
  return undefined;
}

function formatSlackTaskLine(task: LaneTaskResult): string {
  const link = task.prUrl ? ` — <${task.prUrl}|Open Draft PR>` : ' — local branch';
  return `• *[${task.lane}]* ${task.title}${link}`;
}

function formatSlackEscalationLine(task: LaneTaskResult): string {
  const reason = task.failureReason ?? task.summary;
  const action = task.humanActionRequired ?? 'Review logs and decide next step.';
  return `• *[${task.status.toUpperCase()}]* ${task.title}: ${reason} _Action:_ ${action}`;
}

export function buildSlackPayload(
  state: ShiftState,
  standupScript: string,
  options?: { readonly username?: string; readonly reportUrl?: string },
): SlackWebhookPayload {
  const { passedTasks, honestTasks } = splitTasks(state);
  const duration = formatDuration(state.startedAt, state.endedAt);
  const contextParts = [
    `Shift \`${state.shiftId}\``,
    `Mode: *${state.mode.toUpperCase()}*`,
    `Status: *${state.status}*`,
    `Duration: ${duration}`,
    `Cost: $${state.totalCostUsd.toFixed(2)} / $${state.budgetUsd.toFixed(2)}`,
  ];
  if (options?.reportUrl) {
    contextParts.push(`<${options.reportUrl}|View Full Report>`);
  }

  const blocks: Record<string, unknown>[] = [
    {
      type: 'header',
      text: {
        type: 'plain_text',
        text: truncateText(`Night Shift Morning Briefing — ${state.sonarAfter.qualityGate}`, 150),
      },
    },
    {
      type: 'context',
      elements: [{ type: 'mrkdwn', text: truncateText(contextParts.join('  •  '), 2900) }],
    },
    {
      type: 'section',
      fields: [
        { type: 'mrkdwn', text: `*Verified Draft PRs*\n${passedTasks.length}` },
        { type: 'mrkdwn', text: `*Needs Human / Refused*\n${honestTasks.length}` },
        { type: 'mrkdwn', text: `*Sonar Quality Gate*\n${state.sonarAfter.qualityGate}` },
        {
          type: 'mrkdwn',
          text: `*Coverage Delta*\n${state.sonarBefore.coveragePercent}% → ${state.sonarAfter.coveragePercent}%`,
        },
        { type: 'mrkdwn', text: `*Hooks Blocked*\n${state.hookInterceptions.length}` },
        {
          type: 'mrkdwn',
          text: `*Time Saved / Cost*\n${state.estimatedDevHoursSaved}h / $${state.totalCostUsd.toFixed(2)}`,
        },
      ],
    },
    { type: 'divider' },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: truncateText(`*30-Second Standup*\n>${standupScript}`, 2900),
      },
    },
  ];

  const prLines =
    passedTasks.length > 0
      ? passedTasks.map(formatSlackTaskLine).join('\n')
      : '_No draft PRs were produced in this run._';
  blocks.push({
    type: 'section',
    text: {
      type: 'mrkdwn',
      text: truncateText(`*Verified Draft PRs Ready for Review (${passedTasks.length})*\n${prLines}`, 2900),
    },
  });

  if (honestTasks.length > 0) {
    blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: truncateText(
          `*Brutally Honest: Needs Human (${honestTasks.length})*\n${honestTasks.map(formatSlackEscalationLine).join('\n')}`,
          2900,
        ),
      },
    });
  }

  if (state.hookInterceptions.length > 0) {
    const hookLines = state.hookInterceptions
      .map((h) => `• *${h.ruleId}* blocked \`${h.command}\` → ${h.recoveryAction ?? h.suggestion}`)
      .join('\n');
    blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: truncateText(`*Saved by Guardrail Hooks (${state.hookInterceptions.length})*\n${hookLines}`, 2900),
      },
    });
  }

  const proofBits: string[] = [];
  if (state.formalVerification?.modelCheckPassed) {
    proofBits.push(
      `Model check: ${state.formalVerification.statesExplored.toLocaleString('en-US')} states, ${state.formalVerification.counterexamplesCount} counterexamples, ${state.formalVerification.plantedBugsCaught}/${state.formalVerification.plantedBugsTotal} planted bugs caught`,
    );
  }
  if (state.skippedOnResumeSteps.length > 0) {
    proofBits.push(`Crash recovery skipped: ${state.skippedOnResumeSteps.join(', ')}`);
  }
  if (proofBits.length > 0) {
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: truncateText(`*Verification & Recovery*\n${proofBits.join('\n')}`, 2900) },
    });
  }

  blocks.push({
    type: 'context',
    elements: [
      {
        type: 'mrkdwn',
        text: 'Draft PRs only • Zero auto-merges to `main` • Delivered by Night Shift',
      },
    ],
  });

  return {
    text: `Night Shift Morning Briefing (${state.shiftId}): ${passedTasks.length} draft PRs, ${honestTasks.length} needing human, Sonar Gate ${state.sonarAfter.qualityGate}.`,
    username: options?.username ?? 'Night Shift',
    blocks,
  };
}

function resolveDiscordColor(state: ShiftState, honestCount: number): number {
  if (
    state.sonarAfter.qualityGate === 'ERROR' ||
    state.status === 'failed' ||
    state.status === 'halted_kill_switch' ||
    state.status === 'crashed'
  ) {
    return 0xf87171;
  }
  if (honestCount > 0) {
    return 0xfbbf24;
  }
  return 0x34d399;
}

export function buildDiscordPayload(
  state: ShiftState,
  standupScript: string,
  options?: { readonly username?: string; readonly reportUrl?: string },
): DiscordWebhookPayload {
  const { passedTasks, honestTasks } = splitTasks(state);
  const fields: Record<string, unknown>[] = [
    { name: 'Verified Draft PRs', value: String(passedTasks.length), inline: true },
    { name: 'Needs Human', value: String(honestTasks.length), inline: true },
    { name: 'Sonar Gate', value: state.sonarAfter.qualityGate, inline: true },
    {
      name: 'Coverage Delta',
      value: `${state.sonarBefore.coveragePercent}% → ${state.sonarAfter.coveragePercent}%`,
      inline: true,
    },
    { name: 'Hooks Blocked', value: String(state.hookInterceptions.length), inline: true },
    {
      name: 'Time Saved / Cost',
      value: `${state.estimatedDevHoursSaved}h / $${state.totalCostUsd.toFixed(2)}`,
      inline: true,
    },
  ];

  const prText =
    passedTasks.length > 0
      ? passedTasks
          .map((t) => `• **[${t.lane}]** ${t.title}${t.prUrl ? ` ([PR](${t.prUrl}))` : ''}`)
          .join('\n')
      : 'No draft PRs were produced in this run.';
  fields.push({
    name: `Draft PRs Ready for Review (${passedTasks.length})`,
    value: truncateText(prText, 1024),
    inline: false,
  });

  if (honestTasks.length > 0) {
    const honestText = honestTasks
      .map(
        (t) =>
          `• **[${t.status.toUpperCase()}]** ${t.title} — ${t.failureReason ?? t.summary} _Next:_ ${t.humanActionRequired ?? 'Review logs.'}`,
      )
      .join('\n');
    fields.push({
      name: `Brutally Honest Escalations (${honestTasks.length})`,
      value: truncateText(honestText, 1024),
      inline: false,
    });
  }

  if (state.hookInterceptions.length > 0) {
    const hookText = state.hookInterceptions
      .map((h) => `• **${h.ruleId}** blocked \`${h.command}\``)
      .join('\n');
    fields.push({
      name: `Saved by Guardrail Hooks (${state.hookInterceptions.length})`,
      value: truncateText(hookText, 1024),
      inline: false,
    });
  }

  const verificationParts: string[] = [];
  if (state.formalVerification?.modelCheckPassed) {
    verificationParts.push(
      `Model Check: ${state.formalVerification.statesExplored.toLocaleString('en-US')} states, ${state.formalVerification.counterexamplesCount} counterexamples`,
    );
  }
  if (state.skippedOnResumeSteps.length > 0) {
    verificationParts.push(`Skipped on resume: ${state.skippedOnResumeSteps.join(', ')}`);
  }
  if (verificationParts.length > 0) {
    fields.push({
      name: 'Formal Proofs & Crash Recovery',
      value: truncateText(verificationParts.join('\n'), 1024),
      inline: false,
    });
  }

  const embed: Record<string, unknown> = {
    title: truncateText(`Night Shift Morning Briefing — ${state.shiftId}`, 256),
    description: truncateText(standupScript, 2000),
    color: resolveDiscordColor(state, honestTasks.length),
    fields,
    footer: {
      text: `Draft PRs only • Zero auto-merges to main • ${state.mode.toUpperCase()} mode • ${formatDuration(state.startedAt, state.endedAt)}`,
    },
    timestamp: state.endedAt ?? state.updatedAt,
  };
  if (options?.reportUrl) {
    embed.url = options.reportUrl;
  }

  return {
    username: options?.username ?? 'Night Shift',
    content: `Morning Briefing ready for shift \`${state.shiftId}\` (Sonar Gate: **${state.sonarAfter.qualityGate}**).`,
    embeds: [embed],
  };
}

function renderEmailTaskListHtml(tasks: readonly LaneTaskResult[]): string {
  if (tasks.length === 0) {
    return '<p style="color:#9696a6;font-style:italic;margin:0;">No draft PRs were produced in this run.</p>';
  }
  return tasks
    .map((task) => {
      const prLink = task.prUrl
        ? ` <a href="${escapeHtml(task.prUrl)}" style="color:#ac9aff;font-weight:600;text-decoration:none;">Open Draft PR &rarr;</a>`
        : '';
      return `<div style="background:#18181f;border:1px solid #26262d;border-radius:8px;padding:12px 14px;margin-bottom:8px;">
        <div style="font-family:monospace;font-size:11px;color:#ac9aff;text-transform:uppercase;">${escapeHtml(task.lane)}</div>
        <div style="font-weight:600;color:#ececf1;margin-top:2px;">${escapeHtml(task.title)}</div>
        <div style="font-size:13px;color:#c2c2cf;margin-top:4px;">${escapeHtml(task.summary)}${prLink}</div>
      </div>`;
    })
    .join('');
}

function renderEmailEscalationHtml(tasks: readonly LaneTaskResult[]): string {
  if (tasks.length === 0) {
    return '<p style="color:#9696a6;font-style:italic;margin:0;">Every queued task cleared mechanical verification.</p>';
  }
  return tasks
    .map(
      (task) => `<div style="background:#18181f;border:1px solid #26262d;border-left:3px solid #f87171;border-radius:8px;padding:12px 14px;margin-bottom:8px;">
        <div style="font-family:monospace;font-size:11px;color:#f87171;text-transform:uppercase;">${escapeHtml(task.status.replace('_', ' '))} &bull; ${escapeHtml(task.lane)}</div>
        <div style="font-weight:600;color:#ececf1;margin-top:2px;">${escapeHtml(task.title)}</div>
        <div style="font-size:13px;color:#c2c2cf;margin-top:4px;"><strong>Stopped:</strong> ${escapeHtml(task.failureReason ?? task.summary)}</div>
        <div style="font-size:13px;color:#fbbf24;margin-top:4px;"><strong>Action needed:</strong> ${escapeHtml(task.humanActionRequired ?? 'Review logs and decide next step.')}</div>
      </div>`,
    )
    .join('');
}

function renderEmailHooksHtml(state: ShiftState): string {
  if (state.hookInterceptions.length === 0) {
    return '<p style="color:#9696a6;font-style:italic;margin:0;">Zero unsafe commands attempted.</p>';
  }
  return state.hookInterceptions
    .map(
      (hook) => `<div style="background:#18181f;border:1px solid #26262d;border-left:3px solid #ac9aff;border-radius:8px;padding:10px 14px;margin-bottom:8px;">
        <div style="font-family:monospace;font-size:11px;color:#ac9aff;">${escapeHtml(hook.ruleId)} &bull; ${escapeHtml(hook.lane)}/${escapeHtml(hook.taskId)}</div>
        <div style="font-family:monospace;font-size:12px;color:#f87171;margin-top:4px;">${escapeHtml(hook.command)}</div>
        <div style="font-size:12px;color:#c2c2cf;margin-top:4px;">${escapeHtml(hook.recoveryAction ?? hook.suggestion)}</div>
      </div>`,
    )
    .join('');
}

export function renderMorningBriefingEmailHtml(
  state: ShiftState,
  standupScript: string,
  options?: { readonly reportUrl?: string },
): string {
  const { passedTasks, honestTasks } = splitTasks(state);
  const gateColor = state.sonarAfter.qualityGate === 'OK' ? '#34d399' : '#f87171';
  const duration = formatDuration(state.startedAt, state.endedAt);
  const reportButton = options?.reportUrl
    ? `<p style="margin:18px 0 0;"><a href="${escapeHtml(options.reportUrl)}" style="display:inline-block;background:#ac9aff;color:#0b0914;font-weight:700;text-decoration:none;padding:10px 18px;border-radius:8px;font-size:14px;">Open Interactive Morning Briefing</a></p>`
    : '';
  const fvSection = state.formalVerification
    ? `<h2 style="font-size:16px;color:#ececf1;border-bottom:1px solid #26262d;padding-bottom:6px;margin:22px 0 10px;">Formal Verification</h2>
       <p style="font-size:13px;color:#c2c2cf;margin:0;">Model Check: <strong>${state.formalVerification.modelCheckPassed ? 'PASS' : 'FAIL'}</strong> (${escapeHtml(state.formalVerification.statesExplored.toLocaleString('en-US'))} states, ${state.formalVerification.counterexamplesCount} counterexamples, ${state.formalVerification.plantedBugsCaught}/${state.formalVerification.plantedBugsTotal} planted bugs caught) &bull; AnTT: <strong>${escapeHtml(state.formalVerification.anttProofStatus)}</strong> (${state.formalVerification.anttTheoremsProved} theorems)</p>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8" /><title>Night Shift Morning Briefing</title></head>
<body style="margin:0;padding:24px;background:#08080a;color:#ececf1;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;line-height:1.5;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:680px;margin:0 auto;background:#121216;border:1px solid #26262d;border-radius:12px;">
    <tr>
      <td style="padding:24px;">
        <div style="font-family:monospace;font-size:11px;color:#ac9aff;letter-spacing:0.08em;text-transform:uppercase;">Night Shift &bull; Morning Briefing &bull; ${escapeHtml(state.mode.toUpperCase())}</div>
        <h1 style="margin:6px 0 4px;font-size:22px;color:#ececf1;">Overnight Engineering Report</h1>
        <p style="margin:0;font-size:13px;color:#9696a6;">Shift <code>${escapeHtml(state.shiftId)}</code> &bull; Duration: ${escapeHtml(duration)} &bull; Draft PRs only</p>
        ${reportButton}

        <div style="margin:18px 0;padding:12px 14px;background:#18181f;border:1px solid #26262d;border-left:3px solid #ac9aff;border-radius:8px;font-size:13px;color:#d6d6e2;">
          <strong style="color:#ac9aff;">30-Second Standup:</strong> ${escapeHtml(standupScript)}
        </div>

        <table role="presentation" width="100%" cellspacing="0" cellpadding="8" style="border-collapse:collapse;margin:14px 0;font-size:13px;">
          <tr>
            <td style="background:#18181f;border:1px solid #26262d;"><span style="color:#9696a6;font-size:11px;text-transform:uppercase;">Draft PRs</span><br /><strong style="font-size:18px;color:#34d399;">${passedTasks.length}</strong></td>
            <td style="background:#18181f;border:1px solid #26262d;"><span style="color:#9696a6;font-size:11px;text-transform:uppercase;">Needs Human</span><br /><strong style="font-size:18px;color:#fbbf24;">${honestTasks.length}</strong></td>
            <td style="background:#18181f;border:1px solid #26262d;"><span style="color:#9696a6;font-size:11px;text-transform:uppercase;">Sonar Gate</span><br /><strong style="font-size:18px;color:${gateColor};">${escapeHtml(state.sonarAfter.qualityGate)}</strong></td>
            <td style="background:#18181f;border:1px solid #26262d;"><span style="color:#9696a6;font-size:11px;text-transform:uppercase;">Cost</span><br /><strong style="font-size:18px;color:#ececf1;">$${state.totalCostUsd.toFixed(2)}</strong></td>
          </tr>
        </table>

        <h2 style="font-size:16px;color:#ececf1;border-bottom:1px solid #26262d;padding-bottom:6px;margin:22px 0 10px;">SonarQube Before vs. After</h2>
        <table role="presentation" width="100%" cellspacing="0" cellpadding="6" style="border-collapse:collapse;font-size:13px;border:1px solid #26262d;">
          <thead>
            <tr style="background:#18181f;color:#9696a6;text-align:left;">
              <th style="border-bottom:1px solid #26262d;">Metric</th>
              <th style="border-bottom:1px solid #26262d;">Before</th>
              <th style="border-bottom:1px solid #26262d;">After</th>
            </tr>
          </thead>
          <tbody>
            <tr><td style="border-bottom:1px solid #26262d;">Bugs</td><td style="border-bottom:1px solid #26262d;">${state.sonarBefore.bugs}</td><td style="border-bottom:1px solid #26262d;">${state.sonarAfter.bugs}</td></tr>
            <tr><td style="border-bottom:1px solid #26262d;">Vulnerabilities</td><td style="border-bottom:1px solid #26262d;">${state.sonarBefore.vulnerabilities}</td><td style="border-bottom:1px solid #26262d;">${state.sonarAfter.vulnerabilities}</td></tr>
            <tr><td style="border-bottom:1px solid #26262d;">Security Hotspots</td><td style="border-bottom:1px solid #26262d;">${state.sonarBefore.securityHotspots}</td><td style="border-bottom:1px solid #26262d;">${state.sonarAfter.securityHotspots}</td></tr>
            <tr><td style="border-bottom:1px solid #26262d;">Code Smells</td><td style="border-bottom:1px solid #26262d;">${state.sonarBefore.codeSmells}</td><td style="border-bottom:1px solid #26262d;">${state.sonarAfter.codeSmells}</td></tr>
            <tr><td>Coverage</td><td>${state.sonarBefore.coveragePercent}%</td><td style="color:#34d399;"><strong>${state.sonarAfter.coveragePercent}%</strong></td></tr>
          </tbody>
        </table>

        <h2 style="font-size:16px;color:#ececf1;border-bottom:1px solid #26262d;padding-bottom:6px;margin:22px 0 10px;">Verified Draft PRs (${passedTasks.length})</h2>
        ${renderEmailTaskListHtml(passedTasks)}

        <h2 style="font-size:16px;color:#ececf1;border-bottom:1px solid #26262d;padding-bottom:6px;margin:22px 0 10px;">Brutally Honest: Needs Human (${honestTasks.length})</h2>
        ${renderEmailEscalationHtml(honestTasks)}

        <h2 style="font-size:16px;color:#ececf1;border-bottom:1px solid #26262d;padding-bottom:6px;margin:22px 0 10px;">Saved by Guardrail Hooks (${state.hookInterceptions.length})</h2>
        ${renderEmailHooksHtml(state)}

        ${fvSection}

        <p style="margin:24px 0 0;padding-top:12px;border-top:1px solid #26262d;font-size:12px;color:#9696a6;">
          Draft PRs only &bull; Zero auto-merges to <code>main</code> &bull; Estimated dev hours saved: ${state.estimatedDevHoursSaved}h
        </p>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

export function buildEmailPayload(
  state: ShiftState,
  standupScript: string,
  options: {
    readonly from: string;
    readonly to: readonly string[];
    readonly subjectPrefix?: string;
    readonly reportUrl?: string;
  },
): EmailPayload {
  const passedCount = state.tasks.filter((t) => t.status === 'passed').length;
  const prefix = (options.subjectPrefix ?? '[Night Shift]').trim();
  const rawSubject = `${prefix} Morning Briefing ${state.shiftId} — ${passedCount} PRs | Gate ${state.sonarAfter.qualityGate}`;
  const subject = sanitizeHeaderValue(rawSubject.replaceAll('\r', ' ').replaceAll('\n', ' '), 'Subject');
  const from = sanitizeHeaderValue(options.from, 'From');
  extractEmailAddress(from);
  const to = options.to.map((addr) => {
    const clean = sanitizeHeaderValue(addr, 'To');
    extractEmailAddress(clean);
    return clean;
  });

  return {
    from,
    to,
    subject,
    text: renderMorningBriefingMarkdown(state, standupScript),
    html: renderMorningBriefingEmailHtml(state, standupScript, { reportUrl: options.reportUrl }),
  };
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function sendSlackWebhook(
  webhookUrl: string,
  payload: SlackWebhookPayload,
  options?: {
    readonly timeoutMs?: number;
    readonly fetchImpl?: typeof fetch;
    readonly allowInsecureLocalhost?: boolean;
  },
): Promise<DeliveryChannelResult> {
  const deliveredAt = new Date().toISOString();
  const target = maskWebhookUrl(webhookUrl);
  try {
    const parsedUrl = validateWebhookUrl(webhookUrl, options?.allowInsecureLocalhost);
    const res = await fetchWithTimeout(
      parsedUrl.toString(),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      options?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      options?.fetchImpl ?? fetch,
    );
    if (!res.ok) {
      const bodyText = truncateText((await res.text().catch(() => '')).trim(), 200);
      return {
        channel: 'slack',
        status: 'failed',
        target,
        deliveredAt,
        provider: 'webhook',
        httpStatus: res.status,
        detail: `Slack webhook returned HTTP ${res.status}.`,
        error: bodyText || `HTTP ${res.status}`,
      };
    }
    return {
      channel: 'slack',
      status: 'sent',
      target,
      deliveredAt,
      provider: 'webhook',
      httpStatus: res.status,
      detail: `Delivered Slack Block Kit report (HTTP ${res.status}).`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      channel: 'slack',
      status: 'failed',
      target,
      deliveredAt,
      provider: 'webhook',
      detail: 'Slack webhook delivery failed.',
      error: msg,
    };
  }
}

export async function sendDiscordWebhook(
  webhookUrl: string,
  payload: DiscordWebhookPayload,
  options?: {
    readonly timeoutMs?: number;
    readonly fetchImpl?: typeof fetch;
    readonly allowInsecureLocalhost?: boolean;
  },
): Promise<DeliveryChannelResult> {
  const deliveredAt = new Date().toISOString();
  const target = maskWebhookUrl(webhookUrl);
  try {
    const parsedUrl = validateWebhookUrl(webhookUrl, options?.allowInsecureLocalhost);
    const res = await fetchWithTimeout(
      parsedUrl.toString(),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      options?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      options?.fetchImpl ?? fetch,
    );
    if (!res.ok) {
      const bodyText = truncateText((await res.text().catch(() => '')).trim(), 200);
      return {
        channel: 'discord',
        status: 'failed',
        target,
        deliveredAt,
        provider: 'webhook',
        httpStatus: res.status,
        detail: `Discord webhook returned HTTP ${res.status}.`,
        error: bodyText || `HTTP ${res.status}`,
      };
    }
    return {
      channel: 'discord',
      status: 'sent',
      target,
      deliveredAt,
      provider: 'webhook',
      httpStatus: res.status,
      detail: `Delivered Discord embed report (HTTP ${res.status}).`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      channel: 'discord',
      status: 'failed',
      target,
      deliveredAt,
      provider: 'webhook',
      detail: 'Discord webhook delivery failed.',
      error: msg,
    };
  }
}

export async function sendEmailViaResend(
  apiKey: string,
  payload: EmailPayload,
  options?: {
    readonly timeoutMs?: number;
    readonly fetchImpl?: typeof fetch;
    readonly apiUrl?: string;
    readonly allowInsecureLocalhost?: boolean;
  },
): Promise<DeliveryChannelResult> {
  const deliveredAt = new Date().toISOString();
  const target = payload.to.map(maskEmailAddress).join(', ');
  try {
    const endpoint = validateWebhookUrl(
      options?.apiUrl ?? DEFAULT_RESEND_API_URL,
      options?.allowInsecureLocalhost,
    );
    const res = await fetchWithTimeout(
      endpoint.toString(),
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          from: payload.from,
          to: payload.to,
          subject: payload.subject,
          html: payload.html,
          text: payload.text,
        }),
      },
      options?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      options?.fetchImpl ?? fetch,
    );
    if (!res.ok) {
      const bodyText = truncateText((await res.text().catch(() => '')).trim(), 200);
      return {
        channel: 'email',
        status: 'failed',
        target,
        deliveredAt,
        provider: 'resend',
        httpStatus: res.status,
        detail: `Resend API returned HTTP ${res.status}.`,
        error: bodyText || `HTTP ${res.status}`,
      };
    }
    const parsed = (await res.json().catch(() => ({}))) as { id?: unknown };
    const messageId = typeof parsed.id === 'string' ? parsed.id : undefined;
    return {
      channel: 'email',
      status: 'sent',
      target,
      deliveredAt,
      provider: 'resend',
      httpStatus: res.status,
      ...(messageId ? { messageId } : {}),
      detail: `Delivered email via Resend to ${payload.to.length} recipient(s).`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      channel: 'email',
      status: 'failed',
      target,
      deliveredAt,
      provider: 'resend',
      detail: 'Resend email delivery failed.',
      error: msg,
    };
  }
}

export async function sendEmailViaSmtp(
  smtp: {
    readonly host: string;
    readonly port: number;
    readonly secure?: boolean;
    readonly requireTls?: boolean;
    readonly user?: string;
    readonly pass?: string;
    readonly timeoutMs?: number;
  },
  payload: EmailPayload,
): Promise<DeliveryChannelResult> {
  const deliveredAt = new Date().toISOString();
  const target = payload.to.map(maskEmailAddress).join(', ');
  try {
    const result = await sendSmtpMail(smtp, payload);
    return {
      channel: 'email',
      status: 'sent',
      target,
      deliveredAt,
      provider: 'smtp',
      messageId: result.messageId,
      detail: `Delivered email via SMTP (${smtp.host}:${smtp.port}) to ${payload.to.length} recipient(s).`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      channel: 'email',
      status: 'failed',
      target,
      deliveredAt,
      provider: 'smtp',
      detail: `SMTP email delivery failed (${smtp.host}:${smtp.port}).`,
      error: msg,
    };
  }
}

function skipResult(
  channel: DeliveryChannel,
  detail: string,
  provider?: string,
  target = 'unconfigured',
): DeliveryChannelResult {
  return {
    channel,
    status: 'skipped',
    target,
    deliveredAt: new Date().toISOString(),
    ...(provider ? { provider } : {}),
    detail,
  };
}

async function deliverSlackChannel(
  state: ShiftState,
  standupScript: string,
  runtime: DeliveryRuntimeConfig,
  reportUrl: string | undefined,
  options: DeliverMorningBriefingOptions,
): Promise<DeliveryChannelResult> {
  if (!runtime.slack.enabled && !options.dryRun) {
    return skipResult('slack', 'Slack delivery is disabled in config.', 'webhook', 'disabled');
  }
  const payload = buildSlackPayload(state, standupScript, {
    username: runtime.slack.username,
    reportUrl,
  });
  if (options.dryRun) {
    return {
      channel: 'slack',
      status: 'dry_run',
      target: runtime.slack.webhookUrl ? maskWebhookUrl(runtime.slack.webhookUrl) : 'dry-run-preview',
      deliveredAt: new Date().toISOString(),
      provider: 'webhook',
      detail: 'Dry-run preview built for Slack Block Kit payload (0 network calls).',
      payloadPreview: payload,
    };
  }
  if (!runtime.slack.webhookUrl) {
    return skipResult('slack', 'Skipped: set NIGHTSHIFT_SLACK_WEBHOOK_URL to enable Slack delivery.', 'webhook');
  }
  return sendSlackWebhook(runtime.slack.webhookUrl, payload, {
    timeoutMs: runtime.timeoutMs,
    fetchImpl: options.fetchImpl,
    allowInsecureLocalhost: options.allowInsecureLocalhost,
  });
}

async function deliverDiscordChannel(
  state: ShiftState,
  standupScript: string,
  runtime: DeliveryRuntimeConfig,
  reportUrl: string | undefined,
  options: DeliverMorningBriefingOptions,
): Promise<DeliveryChannelResult> {
  if (!runtime.discord.enabled && !options.dryRun) {
    return skipResult('discord', 'Discord delivery is disabled in config.', 'webhook', 'disabled');
  }
  const payload = buildDiscordPayload(state, standupScript, {
    username: runtime.discord.username,
    reportUrl,
  });
  if (options.dryRun) {
    return {
      channel: 'discord',
      status: 'dry_run',
      target: runtime.discord.webhookUrl ? maskWebhookUrl(runtime.discord.webhookUrl) : 'dry-run-preview',
      deliveredAt: new Date().toISOString(),
      provider: 'webhook',
      detail: 'Dry-run preview built for Discord Embed payload (0 network calls).',
      payloadPreview: payload,
    };
  }
  if (!runtime.discord.webhookUrl) {
    return skipResult(
      'discord',
      'Skipped: set NIGHTSHIFT_DISCORD_WEBHOOK_URL to enable Discord delivery.',
      'webhook',
    );
  }
  return sendDiscordWebhook(runtime.discord.webhookUrl, payload, {
    timeoutMs: runtime.timeoutMs,
    fetchImpl: options.fetchImpl,
    allowInsecureLocalhost: options.allowInsecureLocalhost,
  });
}

async function deliverEmailChannel(
  state: ShiftState,
  standupScript: string,
  runtime: DeliveryRuntimeConfig,
  reportUrl: string | undefined,
  options: DeliverMorningBriefingOptions,
): Promise<DeliveryChannelResult> {
  if (!runtime.email.enabled && !options.dryRun) {
    return skipResult('email', 'Email delivery is disabled in config.', runtime.email.provider, 'disabled');
  }
  if (options.dryRun) {
    const previewRecipients = runtime.email.to.length > 0 ? runtime.email.to : ['preview@example.com'];
    const payload = buildEmailPayload(state, standupScript, {
      from: runtime.email.from,
      to: previewRecipients,
      subjectPrefix: runtime.email.subjectPrefix,
      reportUrl,
    });
    return {
      channel: 'email',
      status: 'dry_run',
      target: runtime.email.to.length > 0 ? runtime.email.to.map(maskEmailAddress).join(', ') : 'dry-run-preview',
      deliveredAt: new Date().toISOString(),
      provider: runtime.email.provider === 'none' ? 'preview' : runtime.email.provider,
      detail: 'Dry-run preview built for HTML + Markdown email payload (0 network calls).',
      payloadPreview: {
        from: payload.from,
        to: payload.to.map(maskEmailAddress),
        subject: payload.subject,
        textLength: payload.text.length,
        htmlLength: payload.html.length,
      },
    };
  }
  if (runtime.email.provider === 'none') {
    return skipResult(
      'email',
      'Skipped: set RESEND_API_KEY or SMTP_HOST (and NIGHTSHIFT_EMAIL_TO) to enable email delivery.',
      'none',
    );
  }
  if (runtime.email.to.length === 0) {
    return skipResult(
      'email',
      'Skipped: set NIGHTSHIFT_EMAIL_TO (comma-separated recipients) to enable email delivery.',
      runtime.email.provider,
    );
  }

  let payload: EmailPayload;
  try {
    payload = buildEmailPayload(state, standupScript, {
      from: runtime.email.from,
      to: runtime.email.to,
      subjectPrefix: runtime.email.subjectPrefix,
      reportUrl,
    });
  } catch (err) {
    return {
      channel: 'email',
      status: 'failed',
      target: runtime.email.to.map(maskEmailAddress).join(', '),
      deliveredAt: new Date().toISOString(),
      provider: runtime.email.provider,
      detail: 'Email payload validation failed.',
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (runtime.email.provider === 'resend' && runtime.email.resendApiKey) {
    return sendEmailViaResend(runtime.email.resendApiKey, payload, {
      timeoutMs: runtime.timeoutMs,
      fetchImpl: options.fetchImpl,
      apiUrl: options.resendApiUrl,
      allowInsecureLocalhost: options.allowInsecureLocalhost,
    });
  }
  if (runtime.email.provider === 'smtp' && runtime.email.smtp) {
    return sendEmailViaSmtp({ ...runtime.email.smtp, timeoutMs: runtime.timeoutMs }, payload);
  }
  return skipResult('email', 'Email provider credentials are incomplete.', runtime.email.provider);
}

function writeDeliveryReceipts(outputDir: string, batch: DeliveryBatchResult): void {
  const dir = path.resolve(outputDir);
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, 'delivery-receipts.json');
  const tempPath = `${target}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(batch, null, 2), 'utf8');
  fs.renameSync(tempPath, target);
}

export function loadLatestDeliveryReceipts(reportsDir?: string): DeliveryBatchResult | undefined {
  const target = path.join(path.resolve(reportsDir ?? path.join(process.cwd(), 'reports')), 'delivery-receipts.json');
  if (!fs.existsSync(target)) {
    return undefined;
  }
  try {
    return JSON.parse(fs.readFileSync(target, 'utf8')) as DeliveryBatchResult;
  } catch {
    return undefined;
  }
}

export async function deliverMorningBriefing(
  state: ShiftState,
  options: DeliverMorningBriefingOptions = {},
): Promise<DeliveryBatchResult> {
  const runtime = resolveDeliveryRuntimeConfig(options.config, options.env);
  const selected = options.channels && options.channels.length > 0 ? [...new Set(options.channels)] : [...ALL_DELIVERY_CHANNELS];
  const standupScript = buildStandupAudioScript(state);
  const reportUrl = resolveReportLink(options.reportUrl, runtime.dashboardBaseUrl);
  const results: DeliveryChannelResult[] = [];

  for (const channel of selected) {
    let result: DeliveryChannelResult;
    if (channel === 'slack') {
      result = await deliverSlackChannel(state, standupScript, runtime, reportUrl, options);
    } else if (channel === 'discord') {
      result = await deliverDiscordChannel(state, standupScript, runtime, reportUrl, options);
    } else {
      result = await deliverEmailChannel(state, standupScript, runtime, reportUrl, options);
    }
    results.push(result);

    if (options.logger) {
      const logMeta = {
        data: {
          shiftId: state.shiftId,
          channel: result.channel,
          status: result.status,
          provider: result.provider,
          target: result.target,
          httpStatus: result.httpStatus,
          ...(result.messageId ? { messageId: result.messageId } : {}),
        },
      };
      if (result.status === 'failed') {
        options.logger.warn(
          'delivery_failed',
          `${result.channel} delivery failed (${result.target}): ${result.error ?? result.detail}`,
          logMeta,
        );
      } else {
        options.logger.info(
          `delivery_${result.status}`,
          `${result.channel} delivery ${result.status} (${result.target}): ${result.detail}`,
          logMeta,
        );
      }
    }
  }

  const batch: DeliveryBatchResult = {
    shiftId: state.shiftId,
    attemptedAt: new Date().toISOString(),
    dryRun: Boolean(options.dryRun),
    results,
    allSucceeded: results.every((r) => r.status !== 'failed'),
  };

  if (options.outputDir) {
    writeDeliveryReceipts(options.outputDir, batch);
  }

  return batch;
}
