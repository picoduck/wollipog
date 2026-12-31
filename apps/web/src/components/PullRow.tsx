import { createContext, useContext, type ReactNode } from "react";

/** What a pull to refresh is showing and saying. `PullToRefresh.tsx` reports it to the shell, which
 * loads that file after its first render: a gesture need not delay the Inbox. */
export interface PullStatus {
  row: ReactNode;
  announcement: string;
}

export const NO_PULL: PullStatus = { row: null, announcement: "" };

const PullRowContext = createContext<ReactNode>(null);
export const PullRowProvider = PullRowContext.Provider;

/** Where a page's header draws the row: right under itself. Nothing unless a pull is under way. */
export function PullToRefreshRow() {
  return useContext(PullRowContext);
}
