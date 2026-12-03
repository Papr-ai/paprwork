/**
 * Week in review: last week told as a short story of Moments (cover → time → goals → quiet → peak → next).
 *
 * A Moment is the primitive any tracker can emit. Numbers on a moment always come from WeekFacts;
 * the model only writes words (title, sub, moves), and a validator drops any sentence with a number
 * the facts don't contain. Arc order follows the peak–end rule: the quiet stretch comes before the
 * peak, and the story ends on the peak and one decision.
 */
export type MomentKind = "cover" | "stat" | "wins" | "quiet" | "next";

export interface Bar { label: string; value: number; peak?: boolean }
export interface Move { goal: string; move: string }

export interface Moment {
  kind: MomentKind;
  /** Which goal, or "Your week". */
  kicker: string;
  /** One sentence: the story beat. */
  title: string;
  sub?: string;
  value?: number;
  unit?: string;
  decimals?: number;
  bars?: Bar[];
  /** Concrete things finished (wins card). */
  items?: string[];
  moves?: Move[];
  /** Time on screen; the last card waits for the user. */
  ms?: number;
  /** Goal this moment is about (for "Open goal"). */
  goalId?: string;
}

export interface GoalWeek {
  goalId: string;
  title: string;
  hours: number;
  tasksDone: string[];
  /** In the user's three this week. */
  inThree: boolean;
  /** Top chat titles that went to this goal. */
  chats: string[];
  /** Goal marked done this week. */
  closed: boolean;
}

export interface WeekFacts {
  week: string;
  range: string;
  hours: number;
  days: Bar[];
  chats: number;
  topChats: { title: string; hours: number; goalId: string | null }[];
  goals: GoalWeek[];
  tasksDone: number;
  /** Everything finished, newest last (up to 8): the peak when no goal claims the work. */
  finished: string[];
  briefItemsDone: number;
  /** Open tasks per goal in the three: the pool for next week's moves. */
  nextTasks: Record<string, string[]>;
}

export interface WeekStory {
  week: string;
  range: string;
  moments: Moment[];
  share: { headline: string; line: string };
  /** Cover picture (first card), kept for older clients. */
  art?: string | null;
  /** One picture per moment (null = brand gradient), served from /api/focus/weeks/:week/art?i=N. */
  arts?: (string | null)[];
  writer: string;
}

export interface WeekSummary { week: string; range: string; headline: string; hours: number; seen: boolean; art: boolean }
