// SPDX-License-Identifier: AGPL-3.0-only
import type { ClassSession, ClassTag } from '@plaingym/shared/contracts';
import { cn } from '../../lib/utils.js';
import { nameWrapClass, nameWrapMarker } from '../../components/ui/button.js';
import { Badge } from '../../components/ui/table.js';
import { calendarDate, shiftDate } from './calendar.js';
import { sessionTimes, text, wrappingBadgeClass, type ScheduleOptions } from './session.js';
import { WeekLayout } from './week-layout.js';

export { dayLabel, useWideScreen } from './week-layout.js';

interface ViewProps {
  week: string; today: string; sessions: readonly ClassSession[]; options: ScheduleOptions; onOpen: (session: ClassSession) => void;
  /** The gym's class tags; a session shows its own as badges. */
  tags?: readonly ClassTag[];
}
/** The names of a session's tags, in the order of the gym's tag list. */
export function sessionTagNames(session: Pick<ClassSession, 'tagIds'>, tags: readonly ClassTag[]): string[] {
  return tags.filter((tag) => session.tagIds.includes(tag.id)).map((tag) => tag.name);
}
function days({ week, sessions, options }: ViewProps) {
  return Array.from({ length: 7 }, (_, day) => shiftDate(week, day)).map((date) => ({ date,
    items: sessions.filter((session) => calendarDate(new Date(session.startsAt), options.timezone) === date)
      .sort((left, right) => Date.parse(left.startsAt) - Date.parse(right.startsAt)) }));
}
/** A hovered card turns muted, so its muted badges take the card colour and a ring (which moves nothing) to stay badges. */
const mutedBadgeClass = 'group-hover/session:bg-card group-hover/session:ring-1 group-hover/session:ring-inset group-hover/session:ring-border';
function SessionButton({ session, options, onOpen, tags = [], compact = false }: { session: ClassSession; options: ScheduleOptions;
  onOpen: (session: ClassSession) => void; tags?: readonly ClassTag[] | undefined; compact?: boolean }) {
  const coach = options.coaches.find((entry) => entry.id === session.coachId)?.name;
  const cancelled = session.status === 'cancelled';
  const needsCover = !!session.coverRequest && session.status === 'scheduled', tagNames = sessionTagNames(session, tags);
  return <button type="button" {...nameWrapMarker} onClick={() => onOpen(session)}
    className={cn('group/session flex min-h-11 w-full flex-col items-start gap-1 rounded-lg border border-border bg-card p-3 text-left hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
      nameWrapClass, cancelled && 'bg-muted text-muted-foreground', compact && 'p-1.5')}>
    {/* A week column is too narrow for the times at the name's size: they would break before "AM" or "PM". */}
    <span className={cn('font-medium tabular-nums', compact ? 'text-xs' : 'text-sm')}>{sessionTimes(session, options.timezone)}</span>
    <span className={cn('font-semibold', cancelled && 'line-through', compact && 'text-sm')}>{session.name}</span>
    {coach && !compact && <span className="text-sm text-muted-foreground">{coach}</span>}
    {/* A scheduled class is the usual one, so only another status gets a badge. */}
    {(session.status !== 'scheduled' || needsCover || tagNames.length > 0) && <span className="flex max-w-full flex-wrap gap-1">
      {session.status !== 'scheduled' && <Badge tone="destructive" className={wrappingBadgeClass}>{text(session.status)}</Badge>}
      {needsCover && <Badge tone="warning" className={wrappingBadgeClass}>{text('needsCover')}</Badge>}
      {/* A cancelled card is itself muted, so its tags take the plain card colour and a border to stay badges. */}
      {tagNames.map((name) => <Badge key={name} tone="muted" className={cn(wrappingBadgeClass, cancelled ? 'border border-border bg-card' : mutedBadgeClass)}>{name}</Badge>)}</span>}
  </button>;
}
function ScheduleLayout({ wide, ...props }: ViewProps & { wide: boolean }) {
  return <WeekLayout days={days(props)} today={props.today} wide={wide}
    itemKey={session => session.id}
    renderItem={(session, compact) => <SessionButton session={session} options={props.options} onOpen={props.onOpen} tags={props.tags} compact={compact} />}
    agendaLabel={text('agenda')} todayLabel={text('today')} emptyDayLabel={wide ? undefined : text('noSessionsDay')} />;
}
/** The phone layout: one list of the week, day by day. */
export function AgendaView(props: ViewProps) {
  return <ScheduleLayout {...props} wide={false} />;
}
/** Seven columns, from `lg`. */
export function WeekView(props: ViewProps) {
  return <ScheduleLayout {...props} wide />;
}
