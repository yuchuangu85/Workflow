import type { FixEventPage } from "./jira-fix";

/** Pin a contiguous host page to the snapshot that prompted the read. Never skip newer events. */
export function pinFixEventPage(
  taskId: string,
  after: number,
  highWatermark: number,
  page: FixEventPage,
): FixEventPage {
  const invalid = () => new Error("Invalid fix event page: task, sequence or watermark mismatch");
  if (
    !Number.isSafeInteger(after) ||
    after < 0 ||
    !Number.isSafeInteger(highWatermark) ||
    after > highWatermark ||
    !page ||
    !Array.isArray(page.events) ||
    !Number.isSafeInteger(page.highWatermark) ||
    page.highWatermark < highWatermark
  )
    throw invalid();
  let last = after;
  for (const event of page.events) {
    if (
      !event ||
      event.schemaVersion !== 1 ||
      event.taskId !== taskId ||
      event.seq !== ++last ||
      typeof event.type !== "string" ||
      typeof event.at !== "string"
    )
      throw invalid();
  }
  if (
    last !== page.nextCursor ||
    last > page.highWatermark ||
    (after < highWatermark && last === after)
  )
    throw invalid();
  return {
    events: page.events.filter((event) => event.seq <= highWatermark),
    nextCursor: Math.min(last, highWatermark),
    highWatermark,
  };
}
