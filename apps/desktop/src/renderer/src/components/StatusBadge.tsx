import React from 'react';
import { SHELL_COMMANDS, type SessionStatus } from '@spawnea/domain';
import {
  Radio,
  AlertCircle,
  CheckCircle2,
  Clock,
  Loader2,
  Unplug,
  MessageSquare,
} from 'lucide-react';

export const sessionStatusPresentation = {
  working: {
    label: 'Working',
    badge: 'text-amber-400 bg-amber-500/10 border-amber-500/30',
    tooltip: 'border-amber-500/40 text-amber-300',
    dot: 'bg-amber-400',
    icon: 'text-amber-400',
  },
  idle: {
    label: 'Idle',
    badge: 'text-emerald-400 bg-emerald-500/10 border-emerald-500/30',
    tooltip: 'border-emerald-500/40 text-emerald-300',
    dot: 'bg-emerald-400',
    icon: 'text-emerald-400',
  },
  needs_input: {
    label: 'Needs Input',
    badge: 'text-purple-300 bg-purple-500/15 border-purple-500/40',
    tooltip: 'border-purple-500/50 text-purple-200',
    dot: 'bg-purple-400',
    icon: 'text-purple-400',
  },
} as const;

interface StatusBadgeProps {
  status: SessionStatus;
  isFocused?: boolean;
  isAcknowledged?: boolean;
  promptSnippet?: string;
  errorReason?: string;
  source?: string;
  confidence?: number;
  iconOnly?: boolean;
  className?: string;
  showIcon?: boolean;
  /** A status inspection is in flight; draws a neutral snake border around the icon. */
  isRefreshing?: boolean;
  /** Emphasized Needs Input badge: solid violet with a white icon. */
  emphasizeNeedsInput?: boolean;
}

export function StatusBadge({
  status,
  isFocused = false,
  isAcknowledged = false,
  promptSnippet,
  errorReason,
  source,
  confidence,
  iconOnly = false,
  className = '',
  showIcon = true,
  isRefreshing = false,
  emphasizeNeedsInput = false,
}: StatusBadgeProps): React.JSX.Element {
  let label: string;
  let colorClass: string;
  let tooltipColorClass: string;
  let Icon = CheckCircle2;
  let animClass = '';
  let ringAnimClass = '';

  const isSeen = isAcknowledged || isFocused;

  switch (status) {
    case 'starting':
      label = 'Starting';
      colorClass = 'text-amber-400 bg-amber-500/10 border-amber-500/30';
      tooltipColorClass = 'border-amber-500/40 text-amber-300';
      Icon = Loader2;
      animClass = 'animate-spin';
      ringAnimClass = 'border-dashed border-amber-400 animate-[spin_4s_linear_infinite]';
      break;

    case 'working':
      label = sessionStatusPresentation.working.label;
      colorClass = sessionStatusPresentation.working.badge;
      tooltipColorClass = sessionStatusPresentation.working.tooltip;
      Icon = Radio;
      animClass = 'animate-pulse';
      ringAnimClass = 'border-dashed border-amber-400 animate-[spin_4s_linear_infinite]';
      break;

    case 'needs_input':
      label = sessionStatusPresentation.needs_input.label;
      colorClass = emphasizeNeedsInput
        ? 'text-white bg-violet-600 border-violet-400'
        : sessionStatusPresentation.needs_input.badge;
      tooltipColorClass = sessionStatusPresentation.needs_input.tooltip;
      Icon = MessageSquare;
      animClass = !isSeen ? 'animate-pulse' : '';
      ringAnimClass = !isSeen
        ? 'border-dashed border-purple-400 animate-[spin_3s_linear_infinite]'
        : '';
      break;

    case 'done':
      // 3. Done -> Green
      label = 'Done';
      colorClass = 'text-emerald-400 bg-emerald-500/10 border-emerald-500/30';
      tooltipColorClass = 'border-emerald-500/40 text-emerald-300';
      Icon = CheckCircle2;
      break;

    case 'error':
      // 4. Error -> Red
      label = 'Error';
      colorClass = 'text-rose-400 bg-rose-500/15 border-rose-500/40';
      tooltipColorClass = 'border-rose-500/50 text-rose-200';
      Icon = AlertCircle;
      animClass = !isSeen ? 'animate-pulse' : '';
      ringAnimClass = !isSeen
        ? 'border-dashed border-rose-400 animate-[spin_3s_linear_infinite]'
        : '';
      break;

    case 'disconnected':
      label = 'Disconnected';
      colorClass = 'text-zinc-400 bg-zinc-800 border-zinc-700';
      tooltipColorClass = 'border-zinc-600 text-zinc-300';
      Icon = Unplug;
      break;

    case 'idle':
    default:
      label = sessionStatusPresentation.idle.label;
      colorClass = sessionStatusPresentation.idle.badge;
      tooltipColorClass = sessionStatusPresentation.idle.tooltip;
      Icon = Clock;
      break;
  }

  const detailText = promptSnippet || errorReason;

  if (iconOnly) {
    return (
      <div className="relative group/status inline-flex items-center justify-center">
        <div
          data-testid={`status-badge-${status}`}
          className={`relative flex items-center justify-center w-6 h-6 rounded-full border transition-all ${colorClass} ${className}`}
          title={`${label}${detailText ? `: ${detailText}` : ''}`}
        >
          {isRefreshing && (
            <svg
              data-testid={`status-refresh-${status}`}
              aria-hidden="true"
              viewBox="0 0 32 32"
              className="absolute -inset-[4px] w-[32px] h-[32px] pointer-events-none text-sky-300 animate-spin"
            >
              <circle
                cx="16"
                cy="16"
                r="14.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeDasharray="30 62"
              />
            </svg>
          )}
          {ringAnimClass && (
            <span
              className={`absolute -inset-[3px] rounded-full border pointer-events-none ${ringAnimClass}`}
            />
          )}
          <Icon className={`w-3.5 h-3.5 ${animClass}`} />
          <span className="sr-only">{isRefreshing ? `${label} (refreshing)` : label}</span>
        </div>

        {/* Hover Tooltip anchored to Icon */}
        <div
          className="hidden group-hover/status:flex flex-col gap-1 absolute right-0 top-full mt-1.5 p-2 rounded-md bg-[#161b22] border shadow-2xl z-50 text-[10px] backdrop-blur-md pointer-events-none min-w-[140px] max-w-[240px] leading-tight"
          style={{ zIndex: 100 }}
        >
          <div className="flex items-center gap-1.5 font-semibold">
            <Icon className="w-3.5 h-3.5 shrink-0" />
            <span className={tooltipColorClass}>{label}</span>
          </div>
          {source && (
            <span className="text-[9px] text-zinc-400">
              Source: {source} {confidence !== undefined ? `(${Math.round(confidence * 100)}%)` : ''}
            </span>
          )}
          {detailText && (
            <p className="font-mono text-zinc-300 line-clamp-3 leading-snug break-words border-t border-[#30363d] pt-1 mt-0.5">
              {detailText}
            </p>
          )}
        </div>
      </div>
    );
  }

  return (
    <span
      data-testid={`status-badge-${status}`}
      className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-xs font-medium border ${colorClass} ${className}`}
    >
      {showIcon && <Icon className={`w-3 h-3 ${animClass}`} />}
      <span>{label}</span>
    </span>
  );
}

export function isPureShellSession(
  session: { agentId?: string; status?: SessionStatus },
  agent?: { harness?: string; name?: string; command?: string; id?: string } | null
): boolean {
  const agentId = session.agentId || agent?.id;
  const isTerminalId = Boolean(
    agentId === 'agent-terminal' ||
    agentId === 'shell' ||
    agentId?.endsWith(':shell') ||
    agentId?.endsWith(':terminal')
  );

  if (!agent) {
    return isTerminalId;
  }

  const harnessLower = agent.harness?.toLowerCase() ?? '';
  const commandLower = agent.command
    ? (agent.command.trim().split(/\s+/u)[0]?.split('/').pop()?.toLowerCase() ?? '')
    : '';

  return (
    isTerminalId ||
    harnessLower === 'none' ||
    harnessLower === 'terminal' ||
    harnessLower === 'shell' ||
    agent.name === 'Terminal' ||
    SHELL_COMMANDS.has(harnessLower) ||
    SHELL_COMMANDS.has(commandLower)
  );
}

export function shouldShowStatusBadge(
  session: { agentId?: string; status: SessionStatus },
  agent?: { harness?: string; name?: string; command?: string; id?: string } | null
): boolean {
  const isShell = isPureShellSession(session, agent);
  if (!isShell) return true;
  return session.status !== 'idle' && session.status !== 'done';
}
