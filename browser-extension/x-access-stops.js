(() => {
  const VIEWER_BADGE_COUNTS_RE = /^\/i\/api\/graphql\/[\w-]+\/ViewerBadgeCounts$/;
  function isViewerBadgeCountsBypass429(event) {
    return event?.http_status === 429 &&
      event?.network?.request_type === "page_api" &&
      VIEWER_BADGE_COUNTS_RE.test(String(event?.endpoint || ""));
  }
  function isActionableNarrowAccessStop(event) {
    return [401, 403, 429].includes(event?.http_status) && !isViewerBadgeCountsBypass429(event);
  }
  function firstActionableNarrowStop(entries) {
    return (Array.isArray(entries) ? entries : []).find(isActionableNarrowAccessStop) || null;
  }
  function accessStopFromObservation(entry, includeNarrow) {
    if (entry?.reason) return entry;
    return includeNarrow ? firstActionableNarrowStop(entry?.narrow) : null;
  }
  function bypassedNarrowEvents(entries) {
    return (Array.isArray(entries) ? entries : []).filter(isViewerBadgeCountsBypass429);
  }
  globalThis.YangmaoAccessStops = {
    isViewerBadgeCountsBypass429,
    isActionableNarrowAccessStop,
    firstActionableNarrowStop,
    accessStopFromObservation,
    bypassedNarrowEvents,
  };
})();
