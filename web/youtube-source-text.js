/* What the YouTube source form says, in setup and in Server settings. */

export const YOUTUBE_MODES = [
  [
    'auto',
    'Automatic (recommended)',
    'Downloads each video to this server so everyone stays in sync. Uses YouTube’s own player if that fails.',
  ],
  ['ytdlp', 'Always download', 'Never loads YouTube’s player in anyone’s browser. Needs yt-dlp.'],
  ['embed', 'YouTube’s player only', 'Each person’s browser streams from YouTube. Nothing is stored on this server.'],
];

/** Whether YouTube will work as set up now, from the server's look for yt-dlp and FFmpeg. */
export function youtubeStatus(delivery, probe) {
  if (delivery === 'embed') return 'Ready. Videos play in YouTube’s own player.';
  if (probe.ok)
    return probe.ffmpeg
      ? 'Ready. yt-dlp and FFmpeg are installed.'
      : 'Ready. yt-dlp is installed. Install FFmpeg for the best quality.';
  return delivery === 'ytdlp'
    ? 'yt-dlp isn’t installed, and Always download needs it. Install it, or set its location under Advanced options.'
    : 'yt-dlp isn’t installed, so videos play in YouTube’s own player. Install yt-dlp for closer sync.';
}
