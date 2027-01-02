# flight-data-overlay

A transparent overlay that draws a drone's recorded flight data over footage.
A height gauge on the right has a marker that follows the recorded height, with
the live value beside it. A track map at the bottom left draws the path flown.

## Files

- `flight-data-overlay.html`: the mountable sub-composition (install target:
  `compositions/components/flight-data-overlay.html`).
- `srt-to-samples.mjs`: turns a DJI `.SRT` file into the `samples` string
  (install target: `compositions/components/flight-data-overlay/srt-to-samples.mjs`).
- `registry-item.json`: registry metadata and the variables block.

## Variables

| id            | type   | default             | notes                                                                                                |
| ------------- | ------ | ------------------- | ---------------------------------------------------------------------------------------------------- |
| `samples`     | string | synthetic 12 s path | `seconds,height[,east,north]` rows separated by `;`; source-clip seconds, metres                     |
| `marks`       | string | `4:Mark A,8:Mark B` | comma-separated `seconds:label`, up to 6; each appears when the flight reaches it                    |
| `show`        | enum   | `both`              | `both`, `height` or `track`; the map is also hidden without east/north or when the path is under 1 m |
| `units`       | enum   | `m`                 | `m` or `ft`; changes the displayed value only                                                        |
| `sourceStart` | number | `0`                 | source second shown at mount start                                                                   |
| `sourceRate`  | number | `1`                 | source seconds per mount second, 0.1 to 10                                                           |
| `color`       | enum   | `green`             | `green` maps to `--brand`, `blue` to `--accent`, `violet` to `--accent-2`                            |

The overlay has no exit transition. To fade it out, animate the mount in the
host composition.

## Get the data

```bash
node compositions/components/flight-data-overlay/srt-to-samples.mjs DJI_0001.SRT --every 0.5
```

The script prints the `samples` string. It reads the bracketed `.SRT` format
DJI drones write next to the video. If the `.SRT` file is missing but the MP4
has the track embedded, extract it first:

```bash
ffmpeg -i flight.MP4 -map 0:s:0 flight.srt
```

To cover only part of a recording, add `--from` and `--to` (source seconds).
Times stay in source-clip seconds. This also sets the gauge range, because the
gauge spans the lowest to highest sample.

## Keep it in sync

Set `sourceStart` to the video's `data-media-start` and `sourceRate` to its
playback speed. If a clip changes speed midway, mount the overlay once per
section.

## Worked example

A clip that starts 12 s into the recording and plays at double speed:

```html
<div
  class="clip"
  data-composition-id="flight-data-overlay"
  data-composition-src="compositions/components/flight-data-overlay.html"
  data-variable-values='{"samples":"12,4,0,0;16,18,6,9;20,31,15,14","marks":"16:Halfway","sourceStart":12,"sourceRate":2}'
  data-start="0"
  data-duration="4"
  data-track-index="1"
></div>
```

## Privacy

The script outputs heights above takeoff and metres relative to the first kept
position. Absolute coordinates, dates and `abs_alt` never appear in the output.
