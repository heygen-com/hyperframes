export const SDR_RGB_TO_BT709_FILTER = "scale=out_color_matrix=bt709:out_range=tv:flags=neighbor";

export const SDR_BT709_TV_SETPARAMS_FILTER =
  "setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv";

export const SDR_RGB_TO_TAGGED_BT709_FILTER = `${SDR_RGB_TO_BT709_FILTER},${SDR_BT709_TV_SETPARAMS_FILTER}`;

export const SDR_CAPTURE_TO_BT709_FILTER = `scale=in_color_matrix=bt601:in_range=pc:flags=neighbor+accurate_rnd,format=gbrp,${SDR_RGB_TO_TAGGED_BT709_FILTER}`;

export const sdrFilterKeepingAlpha = (pixelFormat: string): string =>
  pixelFormat.startsWith("yuva") ? SDR_RGB_TO_TAGGED_BT709_FILTER : SDR_CAPTURE_TO_BT709_FILTER;
