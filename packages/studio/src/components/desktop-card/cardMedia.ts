// Public CDN assets for the Desktop app showcase card and Catalog upsell (no binaries in repo).
const CARD_ASSET_BASE = "https://static.heygen.ai/hyperframes-oss/studio/desktop-card/v1";
const MOMENT_M1949_BASE = "https://static.heygen.ai/hyperframes-oss/desktop/moments/v6/M1949";

export const CARD_MEDIA = {
  editorFrame: `${CARD_ASSET_BASE}/editor-frame.jpg`,
  kimiRefVideo: `${CARD_ASSET_BASE}/kimi-ref.mp4`,
  kimiRefPoster: `${CARD_ASSET_BASE}/kimi-ref.jpg`,
  kimiResVideo: `${CARD_ASSET_BASE}/kimi-res.mp4`,
  arollRefVideo: `${CARD_ASSET_BASE}/aroll-ref.mp4`,
  arollRefPoster: `${CARD_ASSET_BASE}/aroll-ref.jpg`,
  arollResVideo: `${CARD_ASSET_BASE}/aroll-res.mp4`,
  arollResPoster: `${CARD_ASSET_BASE}/aroll-res.jpg`,
  momentM1949Video: `${MOMENT_M1949_BASE}/clip.mp4`,
  momentM1949Poster: `${MOMENT_M1949_BASE}/still.jpg`,
  syncRetroMac: `${CARD_ASSET_BASE}/sync-retro-mac.jpg`,
  syncCode2Video: `${CARD_ASSET_BASE}/sync-code2video.jpg`,
  syncStreamClips: `${CARD_ASSET_BASE}/sync-stream-clips.jpg`,
  projects: [
    {
      src: `${CARD_ASSET_BASE}/proj-0.webp`,
      title: "Upgrade Your Creative Skills",
      meta: "Created Nov 3 · edited 2h ago",
    },
    {
      src: `${CARD_ASSET_BASE}/proj-1.webp`,
      title: "Fenario Launch Video",
      meta: "Created Oct 27 · edited 20h ago",
    },
    {
      src: `${CARD_ASSET_BASE}/proj-2.webp`,
      title: "HeyGen Website Launch Video",
      meta: "Created Nov 2 · edited 2d ago",
    },
    {
      src: `${CARD_ASSET_BASE}/proj-3.webp`,
      title: "hf-studio-top5",
      meta: "Created Oct 30 · edited 4d ago",
    },
    {
      src: `${CARD_ASSET_BASE}/proj-4.webp`,
      title: "computer-use-launch",
      meta: "Created Oct 30 · edited 5d ago",
    },
    {
      src: `${CARD_ASSET_BASE}/proj-5.webp`,
      title: "Untitled 17",
      meta: "Created Oct 30 · edited 5d ago",
    },
  ],
  synced: [
    {
      src: `${CARD_ASSET_BASE}/sync-stream-clips.jpg`,
      title: "stream-clips-launch",
      meta: "Synced from the preview",
    },
    {
      src: `${CARD_ASSET_BASE}/sync-code2video.jpg`,
      title: "code2video-arena-teaser",
      meta: "Synced from the preview",
    },
    {
      src: `${CARD_ASSET_BASE}/sync-retro-mac.jpg`,
      title: "retro-mac-breakdown",
      meta: "Synced from the preview",
    },
  ],
  library: [
    { src: `${CARD_ASSET_BASE}/tile-elevenlabs.webp`, title: "ElevenLabs", meta: "24M views" },
    { src: `${CARD_ASSET_BASE}/tile-anvisha.webp`, title: "Anvisha", meta: "450K views" },
    { src: `${CARD_ASSET_BASE}/tile-relume.webp`, title: "Relume", meta: "757K views" },
    { src: `${CARD_ASSET_BASE}/tile-claudedevs.webp`, title: "ClaudeDevs", meta: "622K views" },
    {
      src: `${CARD_ASSET_BASE}/kimi-ref.jpg`,
      video: `${CARD_ASSET_BASE}/kimi-ref.mp4`,
      title: "Kimi K3 teaser",
      meta: "@Kimi_Moonshot",
    },
    { src: `${CARD_ASSET_BASE}/tile-mirage.webp`, title: "Mirage", meta: "134K views" },
  ],
} as const;
