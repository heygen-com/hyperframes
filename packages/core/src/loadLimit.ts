type PlatformNavigator = Pick<Navigator, "userAgent"> & { userAgentData?: { platform?: string } };

/** How long a film may load before it counts as failed: about p99 of first frames on that OS, plus 30%. */
export function loadLimitMs(nav: PlatformNavigator = navigator): number {
  const platform = nav.userAgentData?.platform || nav.userAgent;
  if (/Android|CrOS|Chrome OS/i.test(platform)) return 120_000;
  if (/Win/.test(platform)) return 90_000;
  if (/Linux|X11/i.test(platform)) return 30_000;
  return 120_000;
}
