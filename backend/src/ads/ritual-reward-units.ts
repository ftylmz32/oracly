/** Rewarded units that may advance a free coffee or palm step. */
const RITUAL_UNITS = new Set([
  'ca-app-pub-3940256099942544/5224354917',
  'ca-app-pub-3940256099942544/1712485313',
  'ca-app-pub-8094570449180229/1348268811',
  'ca-app-pub-8094570449180229/5085964155',
]);

/** The gem rewarded unit. It must never move a fortune step. */
const GEM_UNITS = new Set([
  'ca-app-pub-8094570449180229/7167622036',
]);

/** The gem units, for disjointness checks of other reward catalogs (energy). */
export function gemRewardUnitIds(): readonly string[] {
  return [...GEM_UNITS];
}

export function ritualRewardUnitAllowed(adUnit: string | null, extra: readonly string[] = []): boolean {
  if (!adUnit || GEM_UNITS.has(adUnit)) return false;
  if (RITUAL_UNITS.has(adUnit)) return true;
  return extra.includes(adUnit);
}
