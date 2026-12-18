import React, { memo, type SVGProps, useId } from "react";
import {
  AlarmClock as LucideAlarmClock,
  AlarmClockOff as LucideAlarmClockOff,
  Archive as LucideArchive,
  ArrowDown as LucideArrowDown,
  ArrowLeftRight as LucideArrowLeftRight,
  ArrowRightLeft as LucideArrowRightLeft,
  ArrowUp as LucideArrowUp,
  ArrowUpRight as LucideArrowUpRight,
  AtSign as LucideAtSign,
  Ban as LucideBan,
  Bell as LucideBell,
  BookOpen as LucideBookOpen,
  Bot as LucideBot,
  Braces as LucideBraces,
  Brain as LucideBrain,
  Building as LucideBuilding,
  CalendarClock as LucideCalendarClock,
  ChartNoAxesColumn as LucideChartNoAxesColumn,
  Check as LucideCheck,
  CircleAlert as LucideCircleAlert,
  CircleCheck as LucideCircleCheck,
  ChevronDown as LucideChevronDown,
  ChevronLeft as LucideChevronLeft,
  ChevronRight as LucideChevronRight,
  ChevronUp as LucideChevronUp,
  ChevronsDown as LucideChevronsDown,
  ChevronsDownUp as LucideChevronsDownUp,
  ChevronsUp as LucideChevronsUp,
  ChevronsUpDown as LucideChevronsUpDown,
  Circle as LucideCircle,
  CircleUserRound as LucideCircleUserRound,
  CircleX as LucideCircleX,
  CircleDot as LucideCircleDot,
  Database as LucideDatabase,
  CircleGauge as LucideCircleGauge,
  Cpu as LucideCpu,
  CirclePause as LucideCirclePause,
  ClipboardList as LucideClipboardList,
  Clock as LucideClock,
  CloudOff as LucideCloudOff,
  Code as LucideCode,
  CodeXml as LucideCodeXml,
  Columns3 as LucideColumns3,
  Copy as LucideCopy,
  DollarSign as LucideDollarSign,
  Download as LucideDownload,
  CornerUpLeft as LucideCornerUpLeft,
  Ellipsis as LucideEllipsis,
  EllipsisVertical as LucideEllipsisVertical,
  ExternalLink as LucideExternalLink,
  Eye as LucideEye,
  EyeOff as LucideEyeOff,
  File as LucideFile,
  FileCode as LucideFileCode,
  FileClock as LucideFileClock,
  FileDiff as LucideFileDiff,
  FilePen as LucideFilePen,
  FilePlus as LucideFilePlus,
  FileSearch as LucideFileSearch,
  FileText as LucideFileText,
  Files as LucideFiles,
  Film as LucideFilm,
  Fence as LucideFence,
  FingerprintPattern as LucideFingerprintPattern,
  Folder as LucideFolder,
  FolderInput as LucideFolderInput,
  FolderOpen as LucideFolderOpen,
  FolderKanban as LucideFolderKanban,
  Gauge as LucideGauge,
  GitBranch as LucideGitBranch,
  GitBranchPlus as LucideGitBranchPlus,
  GitFork as LucideGitFork,
  ArrowsToAxisDashedHorizontal as LucideArrowsToAxisDashedHorizontal,
  GitPullRequest as LucideGitPullRequest,
  Globe as LucideGlobe,
  Hash as LucideHash,
  Grid2X2 as LucideGrid2X2,
  Hammer as LucideHammer,
  History as LucideHistory,
  Image as LucideImage,
  ImageOff as LucideImageOff,
  Inbox as LucideInbox,
  Info as LucideInfo,
  Key as LucideKey,
  Keyboard as LucideKeyboard,
  KeyRound as LucideKeyRound,
  LayoutGrid as LucideLayoutGrid,
  Link as LucideLink,
  List as LucideList,
  ListChecks as LucideListChecks,
  ListFilter as LucideListFilter,
  ListTodo as LucideListTodo,
  ChartGantt as LucideChartGantt,
  Network as LucideNetwork,
  Route as LucideRoute,
  Locate as LucideLocate,
  Lock as LucideLock,
  Logs as LucideLogs,
  LockKeyhole as LucideLockKeyhole,
  MapPinOff as LucideMapPinOff,
  Mail as LucideMail,
  MessageCircleQuestion as LucideMessageCircleQuestion,
  MessageSquare as LucideMessageSquare,
  MessageSquareCheck as LucideMessageSquareCheck,
  MessageSquareCode as LucideMessageSquareCode,
  MessageSquareDot as LucideMessageSquareDot,
  MessagesSquare as LucideMessagesSquare,
  Mic as LucideMic,
  Monitor as LucideMonitor,
  MonitorCog as LucideMonitorCog,
  Package as LucidePackage,
  PanelBottom as LucidePanelBottom,
  PanelLeftClose as LucidePanelLeftClose,
  PanelLeftOpen as LucidePanelLeftOpen,
  PanelRight as LucidePanelRight,
  Maximize2 as LucideMaximize2,
  Minimize2 as LucideMinimize2,
  Palette as LucidePalette,
  Paperclip as LucidePaperclip,
  Pencil as LucidePencil,
  Pin as LucidePin,
  PinOff as LucidePinOff,
  Play as LucidePlay,
  Plus as LucidePlus,
  RefreshCw as LucideRefreshCw,
  Repeat as LucideRepeat,
  Reply as LucideReply,
  RotateCcw as LucideRotateCcw,
  ScanEye as LucideScanEye,
  ScrollText as LucideScrollText,
  Search as LucideSearch,
  SearchX as LucideSearchX,
  Server as LucideServer,
  Settings as LucideSettings,
  Share as LucideShare,
  Shield as LucideShield,
  ShieldAlert as LucideShieldAlert,
  ShieldCheck as LucideShieldCheck,
  ShieldX as LucideShieldX,
  SlidersHorizontal as LucideSlidersHorizontal,
  Smartphone as LucideSmartphone,
  Sparkles as LucideSparkles,
  Square as LucideSquare,
  SquareTerminal as LucideSquareTerminal,
  Tag as LucideTag,
  Terminal as LucideTerminal,
  TextCursorInput as LucideTextCursorInput,
  TextSelection as LucideTextSelection,
  TimerOff as LucideTimerOff,
  Trash2 as LucideTrash2,
  TriangleAlert as LucideTriangleAlert,
  Upload as LucideUpload,
  UserX as LucideUserX,
  Users as LucideUsers,
  WandSparkles as LucideWandSparkles,
  Waypoints as LucideWaypoints,
  Wifi as LucideWifi,
  WifiOff as LucideWifiOff,
  Wrench as LucideWrench,
  WrapText as LucideWrapText,
  X as LucideX,
  Zap as LucideZap,
  ZoomIn as LucideZoomIn,
  ZoomOut as LucideZoomOut,
  type LucideIcon,
} from "lucide-react";

export type IconProps = SVGProps<SVGSVGElement> & { size?: number };

type LibraryIconProps = IconProps & { glyph: LucideIcon };

/**
 * The interface icon scale (docs/design-system.md §18): 14 beside small text, 16 by default, 20 for
 * prominent toolbar icons, and 24 for empty-state tiles and the phone tab bar.
 */
export const ICON_SIZES: readonly number[] = [14, 16, 20, 24];

/**
 * Sizes off the scale that are owned elsewhere, each with its reason. Product and vendor marks do not
 * render through LibraryIcon, so they need no entry here.
 */
const OFF_SCALE_OWNERS: ReadonlyMap<number, string> = new Map();

// Vite supplies import.meta.env in the browser; the Node test runner has no Vite transform, so it
// falls back to NODE_ENV there, where tests run as development.
const viteEnv = (import.meta as ImportMeta & { env?: { DEV?: boolean } }).env;
const nodeEnv = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
const WARN_OFF_SCALE = viteEnv ? viteEnv.DEV === true : nodeEnv?.NODE_ENV !== "production";
const warnedSizes = new Set<number>();

/** Warn once per size, in development only, when an icon is drawn off the §18 scale. */
function warnIfOffScale(size: number): void {
  if (!WARN_OFF_SCALE || ICON_SIZES.includes(size) || OFF_SCALE_OWNERS.has(size) || warnedSizes.has(size)) return;
  warnedSizes.add(size);
  console.warn(
    `An icon was drawn at ${size}px, which is off the icon scale (${ICON_SIZES.join(", ")}). ` +
    "Use the nearest allowed size (docs/design-system.md §18).",
  );
}

/** Keep Lucide glyphs on Wollipog's size, stroke, class, and accessibility contract. Memoized: an
 * icon's props rarely change, and a streamed event re-renders the controls around many (#2763). */
const LibraryIcon = memo(function LibraryIcon({ glyph: Glyph, size = 16, className, children: _children, ...props }: LibraryIconProps) {
  warnIfOffScale(size);
  return (
    <Glyph
      size={size}
      strokeWidth={1.8}
      aria-hidden="true"
      focusable="false"
      className={`app-icon${className ? ` ${className}` : ""}`}
      {...props}
    />
  );
});

/** Shared rendering contract for the documented product-mark exceptions below. */
function IconBase({ size = 16, children, className, ...props }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={`app-icon${className ? ` ${className}` : ""}`}
      {...props}
    >
      {children}
    </svg>
  );
}

export function GridIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideGrid2X2} {...props} />;
}

export function InboxIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideInbox} {...props} />;
}

export function ProjectsIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideFolderKanban} {...props} />;
}

export function BoardIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideColumns3} {...props} />;
}

export function ListIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideList} {...props} />;
}

export function FilterIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideListFilter} {...props} />;
}

/** Snooze: a snoozed row's return time (#2209) and the Sessions preview bar's Snooze button (#2210). */
export function AlarmClockIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideAlarmClock} {...props} />;
}

/** Dismiss Reminder: clear a returned reminder (#2214). */
export function DismissReminderIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideAlarmClockOff} {...props} />;
}

export function ConnectionsIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideMonitorCog} {...props} />;
}

export function AutomationsIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideZap} {...props} />;
}

export function ServiceTierIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideGauge} {...props} />;
}

export function CostIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideDollarSign} {...props} />;
}

export function CountIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideHash} {...props} />;
}

/** An entity's own identifier, such as the Pinned Summary's Session ID (#3897). */
export function IdentifierIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideFingerprintPattern} {...props} />;
}

/** The Assistants destination and its threads (#4664). */
export function AssistantsIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideMessagesSquare} {...props} />;
}

export function SkillsIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideWandSparkles} {...props} />;
}

/** Something Wollipog recommends: a built-in skill's recommendation notice (#1972). */
export function RecommendedIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideSparkles} {...props} />;
}

/** Archived Sessions: an outline archive box, like every other rail glyph (§4.1). */
export function ArchiveIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideArchive} {...props} />;
}

export function UsageIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideChartNoAxesColumn} {...props} />;
}

export function ChevronDownIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideChevronDown} {...props} />;
}

export function ChevronRightIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideChevronRight} {...props} />;
}

export function ChevronLeftIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideChevronLeft} {...props} />;
}

export function ChevronUpIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideChevronUp} {...props} />;
}

/** Show Context: Answer Mode shrinks to its head so the transcript shows (#2212). */
export function ChevronsDownIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideChevronsDown} {...props} />;
}

/** Show Answer: Answer Mode's panel opens again (#2212). */
export function ChevronsUpIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideChevronsUp} {...props} />;
}

/** Collapse All: every Campaign Status section folds to its heading (#4781). */
export function CollapseAllIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideChevronsDownUp} {...props} />;
}

/** Expand All: every Campaign Status section unfolds (#4781). */
export function ExpandAllIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideChevronsUpDown} {...props} />;
}

export function PlusIcon(props: IconProps) {
  return <LibraryIcon glyph={LucidePlus} {...props} />;
}

export function PinIcon(props: IconProps) {
  return <LibraryIcon glyph={LucidePin} {...props} />;
}

/** Unpin Session (#2214). */
export function UnpinIcon(props: IconProps) {
  return <LibraryIcon glyph={LucidePinOff} {...props} />;
}

/** Reply to a session: open it with the composer focused (#2214). */
export function ReplyIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideReply} {...props} />;
}

/** Mark Unread: bring back a session's unread dot (#2214). */
export function MarkUnreadIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideMessageSquareDot} {...props} />;
}

/** Mark Read: clear a session's unread dot (#2214). */
export function MarkReadIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideMessageSquareCheck} {...props} />;
}

export function MoreHorizontalIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideEllipsis} {...props} />;
}

export function MoreVerticalIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideEllipsisVertical} {...props} />;
}

export function ShareIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideShare} {...props} />;
}

export function LinkIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideLink} {...props} />;
}

export function DownloadIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideDownload} {...props} />;
}

export function RefreshIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideRefreshCw} {...props} />;
}

export function ResetIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideRotateCcw} {...props} />;
}

export function UpdateIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideUpload} {...props} />;
}

export function SearchIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideSearch} {...props} />;
}

export function SearchOffIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideSearchX} {...props} />;
}

/** A Project with no Location to start sessions in: the Sessions No Location Yet state (#2220). */
export function MapPinOffIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideMapPinOff} {...props} />;
}

/** A Project whose only Locations are on offline machines: the Sessions Location Offline state (#2220). */
export function CloudOffIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideCloudOff} {...props} />;
}

export function CloseIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideX} {...props} />;
}

export function SettingsIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideSettings} {...props} />;
}

export function DeviceIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideSmartphone} {...props} />;
}

export function TeamIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideUsers} {...props} />;
}

export function EditIcon(props: IconProps) {
  return <LibraryIcon glyph={LucidePencil} {...props} />;
}

export function CopyIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideCopy} {...props} />;
}

/** Insert into Draft: put a reply's text into the session's composer draft (#2862). */
export function InsertIntoDraftIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideTextCursorInput} {...props} />;
}

export function CheckIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideCheck} {...props} />;
}

export function SelectLinesIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideTextSelection} {...props} />;
}

export function WrapLinesIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideWrapText} {...props} />;
}

export function WarningIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideTriangleAlert} {...props} />;
}

export function InfoIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideInfo} {...props} />;
}

/** The success tone's icon on toasts and notices (docs/design-system.md §13); an allowed or answered
 * Decision Record (#2204). */
export function SuccessIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideCircleCheck} {...props} />;
}

/** A Decision Record that ended without going ahead: rejected, dismissed, ended early, replaced or
 * resolved by the provider (#2204). */
export function DecisionClosedIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideCircleX} {...props} />;
}

/** A Decision Record blocked by a policy or fail-closed (#2204); an evidence item whose bytes failed
 * the request's digest check (#2197), which fails closed the same way. */
export function DecisionBlockedIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideShieldX} {...props} />;
}

/** A Decision Record whose deadline passed (#2204). */
export function DecisionTimedOutIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideTimerOff} {...props} />;
}

/** A plan step not started yet (docs/design-system.md §18); a completed step is `SuccessIcon`. */
export function PlanPendingIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideCircle} {...props} />;
}

/** The plan step in progress. */
export function PlanInProgressIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideCircleDot} {...props} />;
}

/** The danger tone's icon on toasts and notices (docs/design-system.md §13). */
export function ErrorIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideCircleAlert} {...props} />;
}

export function KeyboardIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideKeyboard} {...props} />;
}

/** Re-Pair…: replace this app's saved pairing with an instance (#3002). */
export function KeyIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideKey} {...props} />;
}

/** Switch: make another saved instance the one this app shows (#3002). */
export function ArrowLeftRightIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideArrowLeftRight} {...props} />;
}

/** A sign-in the session waits for: the Request Card's Sign-In kind (#2198). */
export function SignInIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideKeyRound} {...props} />;
}

/** The provider account a session runs under. */
export function AccountIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideCircleUserRound} {...props} />;
}

export function LockIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideLock} {...props} />;
}

/** Organization-Wide access: everyone in the organization (#2960). */
export function BuildingIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideBuilding} {...props} />;
}

/** A page that needs HTTPS or localhost to check evidence against its digest (#1787, #2197). */
export function SecureContextRequiredIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideLockKeyhole} {...props} />;
}

/** A recording: the play mark over a UI evidence tile's first frame (#2197). */
export function PlayIcon(props: IconProps) {
  return <LibraryIcon glyph={LucidePlay} {...props} />;
}

export function MailIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideMail} {...props} />;
}

export function EyeIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideEye} {...props} />;
}

export function EyeOffIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideEyeOff} {...props} />;
}

export function PanelRightIcon(props: IconProps) {
  return <LibraryIcon glyph={LucidePanelRight} {...props} />;
}

/** Expand Panel: the side panel fills the session's content area (#2845). */
export function Maximize2Icon(props: IconProps) {
  return <LibraryIcon glyph={LucideMaximize2} {...props} />;
}

/** Restore Panel: an expanded side panel returns beside the chat (#2845). */
export function Minimize2Icon(props: IconProps) {
  return <LibraryIcon glyph={LucideMinimize2} {...props} />;
}

/** Zoom In and Zoom Out in the expanded diagram viewer (#5305). */
export function ZoomInIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideZoomIn} {...props} />;
}

export function ZoomOutIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideZoomOut} {...props} />;
}

/** Preview Below: the Sessions preview under the list (#2219). */
export function PanelBottomIcon(props: IconProps) {
  return <LibraryIcon glyph={LucidePanelBottom} {...props} />;
}

/** The rail's foot: Expand Navigation shows the labelled rail (#1968). */
export function PanelLeftOpenIcon(props: IconProps) {
  return <LibraryIcon glyph={LucidePanelLeftOpen} {...props} />;
}

export function PanelLeftCloseIcon(props: IconProps) {
  return <LibraryIcon glyph={LucidePanelLeftClose} {...props} />;
}

export function CommandLineIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideSquareTerminal} {...props} />;
}

export function GlobeIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideGlobe} {...props} />;
}

export function FolderIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideFolder} {...props} />;
}

export function FileIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideFile} {...props} />;
}

/** A file or line reference attached to a message (#2177). */
export function FileCodeIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideFileCode} {...props} />;
}

/** Open a referenced file in the Files panel (#2177). */
export function FolderOpenIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideFolderOpen} {...props} />;
}

/** Why a choice can't be made: a disabled command's reason (#2155). */
export function BanIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideBan} {...props} />;
}

/** An account removed from its machine while it was listed (#2208). */
export function UserXIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideUserX} {...props} />;
}

export function FolderUpIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideCornerUpLeft} {...props} />;
}

export function QuestionIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideMessageCircleQuestion} {...props} />;
}

/** Show Where Asked: the question card's way back to its marker in the transcript (#2205). */
export function LocateIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideLocate} {...props} />;
}

export function MicIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideMic} {...props} />;
}

export function ImageIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideImage} {...props} />;
}

export function ImageOffIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideImageOff} {...props} />;
}

/** A session artifact's kind on its row's tile (#2854): a review report. A patch is `DiffIcon`, a
 * screenshot `ImageIcon`. */
export function ReportIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideClipboardList} {...props} />;
}

/** An HTML preview artifact (#2854). */
export function HtmlIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideCodeXml} {...props} />;
}

/** A test log artifact (#2854). */
export function LogIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideLogs} {...props} />;
}

/** A JSON artifact, such as a verdict (#2854). */
export function JsonIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideBraces} {...props} />;
}

/** A video artifact (#2854). */
export function VideoIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideFilm} {...props} />;
}

/** A message that carries images: a row of the composer's queue tray (#2178). */
export function PaperclipIcon(props: IconProps) {
  return <LibraryIcon glyph={LucidePaperclip} {...props} />;
}

export function AtSignIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideAtSign} {...props} />;
}

export function CodeIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideCode} {...props} />;
}

// Simple Icons 16.29.0 paths (24×24 monochrome product marks), verified against
// Cursor's official brand assets and Zed's official logo_96.svg source asset.
const SIMPLE_ICONS_CURSOR_PATH =
  "M11.503.131 1.891 5.678a.84.84 0 0 0-.42.726v11.188c0 .3.162.575.42.724l9.609 5.55a1 1 0 0 0 .998 0l9.61-5.55a.84.84 0 0 0 .42-.724V6.404a.84.84 0 0 0-.42-.726L12.497.131a1.01 1.01 0 0 0-.996 0M2.657 6.338h18.55c.263 0 .43.287.297.515L12.23 22.918c-.062.107-.229.064-.229-.06V12.335a.59.59 0 0 0-.295-.51l-9.11-5.257c-.109-.063-.064-.23.061-.23";
const SIMPLE_ICONS_ZED_INDUSTRIES_PATH =
  "M2.25 1.5a.75.75 0 0 0-.75.75v16.5H0V2.25A2.25 2.25 0 0 1 2.25 0h20.095c1.002 0 1.504 1.212.795 1.92L10.764 14.298h3.486V12.75h1.5v1.922a1.125 1.125 0 0 1-1.125 1.125H9.264l-2.578 2.578h11.689V9h1.5v9.375a1.5 1.5 0 0 1-1.5 1.5H5.185L2.562 22.5H21.75a.75.75 0 0 0 .75-.75V5.25H24v16.5A2.25 2.25 0 0 1 21.75 24H1.655C.653 24 .151 22.788.86 22.08L13.19 9.75H9.75v1.5h-1.5V9.375A1.125 1.125 0 0 1 9.375 8.25h5.314l2.625-2.625H5.625V15h-1.5V5.625a1.5 1.5 0 0 1 1.5-1.5h13.19L21.438 1.5z";
const OFFICIAL_DEVIN_MARK_PATH =
  "M70 159.333V91.3471C70 88.3592 71.594 85.5983 74.1816 84.1044L133.043 50.1205C135.631 48.6265 138.819 48.6265 141.407 50.1205L200.269 84.1044C202.856 85.5983 204.45 88.3592 204.45 91.3471V126.068C204.708 137.606 210.806 148.734 221.531 154.926C232.256 161.117 244.942 160.834 255.063 155.289L285.132 137.929C287.719 136.435 290.907 136.435 293.495 137.929L352.357 171.913C354.944 173.406 356.538 176.167 356.538 179.155V247.123C356.538 250.111 354.944 252.872 352.357 254.366L293.495 288.35C290.907 289.844 287.719 289.844 285.132 288.35L255.306 271.13C245.146 265.456 232.344 265.117 221.534 271.358C210.809 277.55 204.711 288.678 204.453 300.215V334.926C204.453 337.914 202.859 340.675 200.271 342.169L141.41 376.153C138.822 377.647 135.634 377.647 133.046 376.153L74.1845 342.169C71.5969 340.675 70.0028 337.914 70.0028 334.926V266.959C70.0029 263.971 71.5969 261.21 74.1845 259.716L133.046 225.732C135.634 224.238 138.822 224.238 141.41 225.732L171.547 243.132C181.656 248.638 194.306 248.906 205.005 242.729C215.815 236.488 221.922 225.231 222.088 213.595C221.83 202.057 215.732 189.737 205.008 183.545C194.283 177.353 181.597 177.636 171.476 183.181L141.269 200.72C138.67 202.229 135.461 202.228 132.864 200.716L74.1576 166.562C71.5835 165.065 70 162.311 70 159.333Z";

/**
 * Official Visual Studio Code stable product mark (brand asset bundle dated 2021-06-21). Its shapes
 * carry fixed brand fills, so it is a `multicolor-mark`: inside a disabled control styles.css
 * redraws it in the control's ink, and its shading (`multicolor-mark-shading`, the drop shadows)
 * drops out.
 */
export function VisualStudioCodeIcon({ className, ...props }: IconProps) {
  const instanceId = useId().replace(/:/g, "");
  const maskId = `vscode-mask-${instanceId}`;
  const lowerFilterId = `vscode-lower-filter-${instanceId}`;
  const bodyFilterId = `vscode-body-filter-${instanceId}`;
  const overlayId = `vscode-overlay-${instanceId}`;
  return (
    <IconBase
      viewBox="0 0 100 100"
      fill="none"
      stroke="none"
      {...props}
      className={`multicolor-mark${className ? ` ${className}` : ""}`}
    >
      <mask id={maskId} maskUnits="userSpaceOnUse" x="0" y="0" width="100" height="100" style={{ maskType: "alpha" }}>
        <path
          fillRule="evenodd"
          clipRule="evenodd"
          d="M70.9119 99.3171C72.4869 99.9307 74.2828 99.8914 75.8725 99.1264L96.4608 89.2197C98.6242 88.1787 100 85.9892 100 83.5872V16.4133C100 14.0113 98.6243 11.8218 96.4609 10.7808L75.8725 0.873756C73.7862 -0.130129 71.3446 0.11576 69.5135 1.44695C69.252 1.63711 69.0028 1.84943 68.769 2.08341L29.3551 38.0415L12.1872 25.0096C10.589 23.7965 8.35363 23.8959 6.86933 25.2461L1.36303 30.2549C-0.452552 31.9064 -0.454633 34.7627 1.35853 36.417L16.2471 50.0001L1.35853 63.5832C-0.454633 65.2374 -0.452552 68.0938 1.36303 69.7453L6.86933 74.7541C8.35363 76.1043 10.589 76.2037 12.1872 74.9905L29.3551 61.9587L68.769 97.9167C69.3925 98.5406 70.1246 99.0104 70.9119 99.3171ZM75.0152 27.2989L45.1091 50.0001L75.0152 72.7012V27.2989Z"
          fill="white"
        />
      </mask>
      <g mask={`url(#${maskId})`}>
        <path
          d="M96.4614 10.7962L75.8569 0.875542C73.4719 -0.272773 70.6217 0.211611 68.75 2.08333L1.29858 63.5832C-0.515693 65.2373 -0.513607 68.0937 1.30308 69.7452L6.81272 74.754C8.29793 76.1042 10.5347 76.2036 12.1338 74.9905L93.3609 13.3699C96.086 11.3026 100 13.2462 100 16.6667V16.4275C100 14.0265 98.6246 11.8378 96.4614 10.7962Z"
          fill="#0065A9"
        />
        <g filter={`url(#${lowerFilterId})`}>
          <path
            d="M96.4614 89.2038L75.8569 99.1245C73.4719 100.273 70.6217 99.7884 68.75 97.9167L1.29858 36.4169C-0.515693 34.7627 -0.513607 31.9063 1.30308 30.2548L6.81272 25.246C8.29793 23.8958 10.5347 23.7964 12.1338 25.0095L93.3609 86.6301C96.086 88.6974 100 86.7538 100 83.3334V83.5726C100 85.9735 98.6246 88.1622 96.4614 89.2038Z"
            fill="#007ACC"
          />
        </g>
        <g filter={`url(#${bodyFilterId})`}>
          <path
            d="M75.8578 99.1263C73.4721 100.274 70.6219 99.7885 68.75 97.9166C71.0564 100.223 75 98.5895 75 95.3278V4.67213C75 1.41039 71.0564 -0.223106 68.75 2.08329C70.6219 0.211402 73.4721 -0.273666 75.8578 0.873633L96.4587 10.7807C98.6234 11.8217 100 14.0112 100 16.4132V83.5871C100 85.9891 98.6234 88.1786 96.4586 89.2196L75.8578 99.1263Z"
            fill="#1F9CF0"
          />
        </g>
        <g className="multicolor-mark-shading" style={{ mixBlendMode: "overlay" }} opacity="0.25">
          <path
            fillRule="evenodd"
            clipRule="evenodd"
            d="M70.8511 99.3171C72.4261 99.9306 74.2221 99.8913 75.8117 99.1264L96.4 89.2197C98.5634 88.1787 99.9392 85.9892 99.9392 83.5871V16.4133C99.9392 14.0112 98.5635 11.8217 96.4001 10.7807L75.8117 0.873695C73.7255 -0.13019 71.2838 0.115699 69.4527 1.44688C69.1912 1.63705 68.942 1.84937 68.7082 2.08335L29.2943 38.0414L12.1264 25.0096C10.5283 23.7964 8.29285 23.8959 6.80855 25.246L1.30225 30.2548C-0.513334 31.9064 -0.515415 34.7627 1.29775 36.4169L16.1863 50L1.29775 63.5832C-0.515415 65.2374 -0.513334 68.0937 1.30225 69.7452L6.80855 74.754C8.29285 76.1042 10.5283 76.2036 12.1264 74.9905L29.2943 61.9586L68.7082 97.9167C69.3317 98.5405 70.0638 99.0104 70.8511 99.3171ZM74.9544 27.2989L45.0483 50L74.9544 72.7012V27.2989Z"
            fill={`url(#${overlayId})`}
          />
        </g>
      </g>
      <defs>
        <filter id={lowerFilterId} x="-8.39411" y="15.8291" width="116.727" height="92.2456" filterUnits="userSpaceOnUse" colorInterpolationFilters="sRGB">
          <feFlood floodOpacity="0" result="BackgroundImageFix" />
          <feColorMatrix in="SourceAlpha" type="matrix" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 127 0" />
          <feOffset />
          <feGaussianBlur stdDeviation="4.16667" />
          <feColorMatrix type="matrix" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0.25 0" />
          <feBlend mode="overlay" in2="BackgroundImageFix" result="effect1_dropShadow" />
          <feBlend mode="normal" in="SourceGraphic" in2="effect1_dropShadow" result="shape" />
        </filter>
        <filter id={bodyFilterId} x="60.4167" y="-8.07558" width="47.9167" height="116.151" filterUnits="userSpaceOnUse" colorInterpolationFilters="sRGB">
          <feFlood floodOpacity="0" result="BackgroundImageFix" />
          <feColorMatrix in="SourceAlpha" type="matrix" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 127 0" />
          <feOffset />
          <feGaussianBlur stdDeviation="4.16667" />
          <feColorMatrix type="matrix" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0.25 0" />
          <feBlend mode="overlay" in2="BackgroundImageFix" result="effect1_dropShadow" />
          <feBlend mode="normal" in="SourceGraphic" in2="effect1_dropShadow" result="shape" />
        </filter>
        <linearGradient id={overlayId} x1="49.9392" y1="0.257812" x2="49.9392" y2="99.7423" gradientUnits="userSpaceOnUse">
          <stop stopColor="white" />
          <stop offset="1" stopColor="white" stopOpacity="0" />
        </linearGradient>
      </defs>
    </IconBase>
  );
}

/** Cursor product mark from Simple Icons 16.29.0. */
export function CursorEditorIcon(props: IconProps) {
  return (
    <IconBase fill="currentColor" stroke="none" {...props}>
      <path d={SIMPLE_ICONS_CURSOR_PATH} />
    </IconBase>
  );
}

/** Official Devin mark used by the Devin Desktop product page and favicon. */
export function DevinDesktopIcon(props: IconProps) {
  return (
    <IconBase viewBox="0 0 425 425" fill="currentColor" stroke="none" {...props}>
      <path d={OFFICIAL_DEVIN_MARK_PATH} />
    </IconBase>
  );
}

/** Zed Industries product mark from Simple Icons 16.29.0. */
export function ZedEditorIcon(props: IconProps) {
  return (
    <IconBase fill="currentColor" stroke="none" {...props}>
      <path d={SIMPLE_ICONS_ZED_INDUSTRIES_PATH} />
    </IconBase>
  );
}

/** Filled to preserve the approvals status mark's intentional visual weight. */
export function ShieldIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideShield} fill="currentColor" stroke="none" {...props} />;
}

/** A permission mode that skips approval checks: the composer bar's shield and that mode's permission
 * menu row, amber on the icon only. */
export function ShieldAlertIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideShieldAlert} {...props} />;
}

/** An Orchestrator's fixed permission mode, which nobody changes from the composer bar. */
export function ShieldCheckIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideShieldCheck} {...props} />;
}

/** A plan: the composer bar's Plan toggle and a transcript plan card's head (#2187). `ListChecks`
 * already means the background job list. */
export function PlanIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideListTodo} {...props} />;
}

export function ArrowUpIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideArrowUp} {...props} />;
}

/** The trailing arrow of a link to another page, such as Side Chat's Open Session (#2862). */
export function ArrowUpRightIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideArrowUpRight} {...props} />;
}

export function ArrowDownIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideArrowDown} {...props} />;
}

/** Filled to preserve the non-terminal turn interruption control. A stopped turn's footer shows the
 * same square, at 14px, beside "Stopped at …" (#2169). */
export function StopTurnIcon(props: IconProps) {
  const { style, ...rest } = props;
  return (
    <LibraryIcon
      glyph={LucideSquare}
      fill="currentColor"
      stroke="none"
      {...rest}
      style={{ transform: "scale(0.67)", transformOrigin: "center", ...style }}
    />
  );
}

export function TuningIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideSlidersHorizontal} {...props} />;
}

export function ComputerIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideMonitor} {...props} />;
}

/** A machine reached over SSH, beside `ComputerIcon` for one that runs Wollipog's runner itself. */
export function ServerIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideServer} {...props} />;
}

export function BranchIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideGitBranch} {...props} />;
}

export function ThreadForkIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideGitFork} {...props} />;
}

export function CompactedIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideArrowsToAxisDashedHorizontal} {...props} />;
}

export function EditInForkIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideGitBranchPlus} {...props} />;
}

export function RewindFilesIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideFileClock} {...props} />;
}

export function HandOffIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideArrowRightLeft} {...props} />;
}

export function DialIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideCircleGauge} {...props} />;
}

/** Runner Capacity: the session units a machine runs at once. Both gauges have meanings already. */
export function CapacityIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideCpu} {...props} />;
}

/** A whole collection at once: the Machines list's All Machines row (#2986). */
export function AllMachinesIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideLayoutGrid} {...props} />;
}

export function PullRequestIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideGitPullRequest} {...props} />;
}

export function DiffIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideFileDiff} {...props} />;
}

export function TranscriptHitIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideFileText} {...props} />;
}

export function JobsIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideListChecks} {...props} />;
}

/** An issue campaign's work: Campaign Status in the right panel. */
export function CampaignIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideChartGantt} {...props} />;
}

export function ChildSessionRequestsIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideNetwork} {...props} />;
}

export function WorkflowDecisionsIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideRoute} {...props} />;
}

export function GuardrailsIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideFence} {...props} />;
}

/** An Orchestrator: its controls, Settings › Orchestrator, and an Orchestrator session's type (#4076). */
export function OrchestratorIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideWaypoints} {...props} />;
}

/** A review session's type (#4076). `Eye` already means show and hide. */
export function ReviewSessionIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideScanEye} {...props} />;
}

export function ExternalLinkIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideExternalLink} {...props} />;
}

export function WrenchIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideWrench} {...props} />;
}

export function HeldIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideCirclePause} {...props} />;
}

export function AppearanceIcon(props: IconProps) {
  return <LibraryIcon glyph={LucidePalette} {...props} />;
}

export function NotificationsIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideBell} {...props} />;
}

/** Settings › Storage: how long archived sessions keep their history (#2777). */
export function StorageIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideDatabase} {...props} />;
}

export function NetworkIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideWifi} {...props} />;
}

/** A machine Wollipog can't reach: the offline notice's subject icon (#2988). */
export function WifiOffIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideWifiOff} {...props} />;
}

export function VersionIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideTag} {...props} />;
}

export function UpdatedIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideClock} {...props} />;
}

/** Decision History: the decisions recorded in a session (#2844). */
export function HistoryIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideHistory} {...props} />;
}

/** Side Chat: a question asked beside the session without interrupting its agent (#2844). */
export function MessageSquareIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideMessageSquare} {...props} />;
}

/** A review finding: a note written against a line of the diff (#2851). */
export function FindingIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideMessageSquareCode} {...props} />;
}

export function FilesIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideFiles} {...props} />;
}

export function SkillSourceIcon(props: IconProps) {
  return <LibraryIcon glyph={LucidePackage} {...props} />;
}

/** Transcript step kinds (#2168): one glyph per kind of work a tool call does. */
export function ReadIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideBookOpen} {...props} />;
}

export function FileEditIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideFilePen} {...props} />;
}

/** A file edit that created the file (#2187). */
export function NewFileIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideFilePlus} {...props} />;
}

export function DeleteIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideTrash2} {...props} />;
}

export function MoveIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideFolderInput} {...props} />;
}

export function FileSearchIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideFileSearch} {...props} />;
}

export function TerminalIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideTerminal} {...props} />;
}

export function ThoughtIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideBrain} {...props} />;
}

/** A harness's own output (stderr) as an Agent Log step in the transcript (#2184). */
export function AgentLogIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideScrollText} {...props} />;
}

export function BotIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideBot} {...props} />;
}

/** An automation's schedule in words, on its list row (#2969). */
export function ScheduleIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideRepeat} {...props} />;
}

/** An automation's next run, or Paused, on its list row (#2969). */
export function NextRunIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideCalendarClock} {...props} />;
}

export function ToolIcon(props: IconProps) {
  return <LibraryIcon glyph={LucideHammer} {...props} />;
}
