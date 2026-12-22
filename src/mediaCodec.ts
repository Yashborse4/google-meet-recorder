// src/mediaCodec.ts
// Audio-aware MediaRecorder codec selector prioritizing MP4 (H.265/HEVC + AAC)
// with graceful fallback to H.264 MP4 and WebM so recording always starts.

export type VideoFormatPreference = 'mp4-hevc' | 'mp4-h264' | 'webm';
export type VideoQuality = '720p' | '1080p' | 'max';

export interface CodecCandidate {
  mime: string;
  container: 'mp4' | 'webm';
  codecLabel: string;
  tier: 'hevc' | 'h264' | 'mp4-auto' | 'vp9' | 'vp8' | 'webm-auto';
}

export interface CodecSelection {
  mime: string;
  container: 'mp4' | 'webm';
  codecLabel: string;
  tier: CodecCandidate['tier'];
  fellBack: boolean;
  reason?: string;
}

const HEVC_LEVEL_BY_QUALITY: Record<VideoQuality, string> = {
  '720p': 'L93',
  '1080p': 'L120',
  max: 'L153',
};

const H264_LEVEL_BY_QUALITY: Record<VideoQuality, string> = {
  '720p': '42E01F',
  '1080p': '42E028',
  max: '42E033',
};

function buildHevcCandidates(hasAudio: boolean, quality: VideoQuality): CodecCandidate[] {
  const level = HEVC_LEVEL_BY_QUALITY[quality] || HEVC_LEVEL_BY_QUALITY['1080p'];
  const audioSuffix = hasAudio ? ',mp4a.40.2' : '';
  const codecLabel = hasAudio ? 'H.265/HEVC + AAC' : 'H.265/HEVC';
  return [
    { mime: `video/mp4;codecs=hvc1.1.6.${level}.B0${audioSuffix}`, container: 'mp4', codecLabel, tier: 'hevc' },
    { mime: `video/mp4;codecs=hvc1${audioSuffix}`, container: 'mp4', codecLabel, tier: 'hevc' },
    { mime: `video/mp4;codecs=hev1.1.6.${level}.B0${audioSuffix}`, container: 'mp4', codecLabel, tier: 'hevc' },
    { mime: `video/mp4;codecs=hev1${audioSuffix}`, container: 'mp4', codecLabel, tier: 'hevc' },
  ];
}

function buildH264Candidates(hasAudio: boolean, quality: VideoQuality): CodecCandidate[] {
  const profileLevel = H264_LEVEL_BY_QUALITY[quality] || H264_LEVEL_BY_QUALITY['1080p'];
  const audioSuffix = hasAudio ? ',mp4a.40.2' : '';
  const codecLabel = hasAudio ? 'H.264 + AAC' : 'H.264';
  return [
    { mime: `video/mp4;codecs=avc1.${profileLevel}${audioSuffix}`, container: 'mp4', codecLabel, tier: 'h264' },
    { mime: `video/mp4;codecs=avc1${audioSuffix}`, container: 'mp4', codecLabel, tier: 'h264' },
  ];
}

const MP4_AUTO: CodecCandidate[] = [
  { mime: 'video/mp4', container: 'mp4', codecLabel: 'MP4 (auto)', tier: 'mp4-auto' },
];

const WEBM_AUDIO: CodecCandidate[] = [
  { mime: 'video/webm;codecs=vp9,opus', container: 'webm', codecLabel: 'VP9 + Opus', tier: 'vp9' },
  { mime: 'video/webm;codecs=vp8,opus', container: 'webm', codecLabel: 'VP8 + Opus', tier: 'vp8' },
  { mime: 'video/webm', container: 'webm', codecLabel: 'WebM (auto)', tier: 'webm-auto' },
];

const WEBM_VIDEO_ONLY: CodecCandidate[] = [
  { mime: 'video/webm;codecs=vp9', container: 'webm', codecLabel: 'VP9', tier: 'vp9' },
  { mime: 'video/webm;codecs=vp8', container: 'webm', codecLabel: 'VP8', tier: 'vp8' },
  { mime: 'video/webm', container: 'webm', codecLabel: 'WebM (auto)', tier: 'webm-auto' },
];

export function getRecommendedVideoBitrate(quality: VideoQuality, tier: CodecCandidate['tier']): number {
  if (tier === 'hevc') {
    if (quality === '720p') return 1_500_000;
    if (quality === 'max') return 8_500_000;
    return 4_800_000;
  }
  if (quality === '720p') return 2_500_000;
  if (quality === 'max') return 14_000_000;
  return 8_000_000;
}

export function getRecommendedAudioBitrate(container: 'mp4' | 'webm'): number {
  return container === 'mp4' ? 128_000 : 192_000;
}

function defaultIsTypeSupported(mime: string): boolean {
  try {
    return typeof MediaRecorder !== 'undefined' && typeof MediaRecorder.isTypeSupported === 'function'
      ? MediaRecorder.isTypeSupported(mime)
      : false;
  } catch {
    return false;
  }
}

export function getOrderedCodecCandidates(
  format: VideoFormatPreference = 'mp4-hevc',
  hasAudio: boolean = true,
  quality: VideoQuality = '1080p',
  isSupported: (mime: string) => boolean = defaultIsTypeSupported
): CodecSelection[] {
  const hevc = buildHevcCandidates(hasAudio, quality);
  const h264 = buildH264Candidates(hasAudio, quality);
  const webm = hasAudio ? WEBM_AUDIO : WEBM_VIDEO_ONLY;

  let candidates: CodecCandidate[];
  let preferredTiers: Set<CodecCandidate['tier']>;

  if (format === 'mp4-hevc') {
    candidates = [...hevc, ...h264, ...MP4_AUTO, ...webm];
    preferredTiers = new Set(['hevc']);
  } else if (format === 'mp4-h264') {
    candidates = [...h264, ...MP4_AUTO, ...webm];
    preferredTiers = new Set(['h264', 'mp4-auto']);
  } else {
    candidates = [...webm, ...h264, ...MP4_AUTO];
    preferredTiers = new Set(['vp9', 'vp8', 'webm-auto']);
  }

  const ordered: CodecSelection[] = [];
  for (const c of candidates) {
    if (isSupported(c.mime)) {
      const fellBack = !preferredTiers.has(c.tier);
      ordered.push({
        mime: c.mime,
        container: c.container,
        codecLabel: c.codecLabel,
        tier: c.tier,
        fellBack,
        reason: fellBack
          ? `Requested ${format} is not supported by this browser/GPU; using ${c.codecLabel} (${c.container.toUpperCase()}) instead.`
          : undefined,
      });
    }
  }

  if (ordered.length > 0) {
    return ordered;
  }

  return [
    {
      mime: 'video/webm',
      container: 'webm',
      codecLabel: 'WebM (default)',
      tier: 'webm-auto',
      fellBack: format !== 'webm',
      reason: format !== 'webm' ? `Requested ${format} is not supported; falling back to default WebM.` : undefined,
    },
  ];
}

export function selectRecordingMimeType(
  format: VideoFormatPreference = 'mp4-hevc',
  hasAudio: boolean = true,
  isSupported: (mime: string) => boolean = defaultIsTypeSupported,
  quality: VideoQuality = '1080p'
): CodecSelection {
  return getOrderedCodecCandidates(format, hasAudio, quality, isSupported)[0];
}

export function describeFormatSupport(
  format: VideoFormatPreference,
  isSupported: (mime: string) => boolean = defaultIsTypeSupported,
  quality: VideoQuality = '1080p'
): { ok: boolean; message: string } {
  const sel = selectRecordingMimeType(format, true, isSupported, quality);
  if (!sel.fellBack) {
    return { ok: true, message: `Supported in this browser (${sel.codecLabel}, .${sel.container})` };
  }
  return {
    ok: false,
    message: `Not natively supported here; will record ${sel.codecLabel} (.${sel.container})`,
  };
}
