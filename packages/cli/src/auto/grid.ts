const FPS = 30;

export const onGrid = (seconds: number): number =>
  Math.round((Math.round(seconds * FPS) / FPS) * 1000) / 1000;

const framesIn = (seconds: number): number => Math.round(seconds * FPS);

export const lastsWithin = (seconds: number, min: number, max: number): boolean =>
  framesIn(min) <= framesIn(seconds) && framesIn(seconds) <= framesIn(max);
