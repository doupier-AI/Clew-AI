import { type SyntheticEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FeatureGuideId } from "@clew/capture-contracts";
import { usePrefersReducedMotion } from "../../app/usePrefersReducedMotion";
import { Icon, IconButton } from "../../components/ui";
import { useOnboardingMediaBaseUrl } from "../auth/WebsiteSession";
import { getFeatureGuideMeta, resolveFeatureGuideMedia } from "./guide-catalog";

export interface FeatureGuidePlayerProps {
  guideId: FeatureGuideId;
  variant?: "modal" | "inline";
  onDismiss?: () => void;
  /** 可选覆盖媒体基址；传 null 时强制渲染纯排版说明卡，传 undefined 时读取 SiteRuntimeContext */
  mediaBaseUrl?: string | null;
  /** 可选覆写开发环境回退策略（主要供测试验证生产无基址降级行为） */
  isDevFallback?: boolean;
  className?: string;
}

type PlayerStage = "video" | "poster" | "card";

function formatGuideTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "00:00";
  const total = Math.floor(seconds);
  const minutes = Math.floor(total / 60);
  const remainder = total % 60;
  return `${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`;
}

/**
 * 弹窗（variant="modal"）与设置页内联（variant="inline"）共用的 16:10 功能演示播放器：
 * - 禁用原生 <video controls>，外置画布下方控制栏，避免遮挡底部烧录字幕；
 * - 播完停在尾帧不循环，并在画布中央浮出「重新播放」按钮；
 * - 严格由真实 onPlay/onPause/onEnded 驱动播放态，捕获 video.play() Promise rejection；
 * - 尊重 prefers-reduced-motion: reduce（默认不自动播）；
 * - 末位 <source onError> 切入 WebP 封面 <img>，封面再失败或生产未配基址时降级为纯排版说明卡（零媒体请求）。
 */
export function FeatureGuidePlayer({
  guideId,
  variant = "modal",
  onDismiss,
  mediaBaseUrl,
  isDevFallback,
  className,
}: FeatureGuidePlayerProps) {
  const meta = getFeatureGuideMeta(guideId);
  const siteMediaBaseUrl = useOnboardingMediaBaseUrl();
  const prefersReducedMotion = usePrefersReducedMotion();

  const effectiveBaseUrl = mediaBaseUrl === null ? undefined : (mediaBaseUrl ?? siteMediaBaseUrl);
  const effectiveIsDev = mediaBaseUrl === null ? false : isDevFallback;

  const media = useMemo(
    () => resolveFeatureGuideMedia(guideId, effectiveBaseUrl, { isDev: effectiveIsDev }),
    [effectiveBaseUrl, effectiveIsDev, guideId],
  );

  const mediaKey = `${guideId}:${media?.mp4Url ?? "none"}`;
  const [fallbackState, setFallbackState] = useState<{ key: string; level: PlayerStage }>(() => ({
    key: mediaKey,
    level: media ? "video" : "card",
  }));

  const stage: PlayerStage = !media
    ? "card"
    : fallbackState.key === mediaKey
      ? fallbackState.level
      : "video";

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [hasEnded, setHasEnded] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);

  useEffect(() => {
    setIsPlaying(false);
    setHasEnded(false);
    setCurrentTime(0);
    setDuration(0);
  }, [mediaKey]);

  useEffect(() => {
    if (stage !== "video" || prefersReducedMotion) return;
    const video = videoRef.current;
    if (!video) return;
    video.muted = true;
    try {
      const playPromise = video.play();
      if (playPromise && typeof playPromise.catch === "function") {
        playPromise.catch(() => {
          setIsPlaying(false);
        });
      }
    } catch {
      setIsPlaying(false);
    }
  }, [mediaKey, prefersReducedMotion, stage]);

  const playVideo = useCallback(
    (restart = false) => {
      const video = videoRef.current;
      if (!video) return;
      video.muted = true;
      if (restart || hasEnded || (duration > 0 && video.currentTime >= duration)) {
        try {
          video.currentTime = 0;
        } catch {
          // Ignore seek errors on unready media in synthetic DOM environments.
        }
        setCurrentTime(0);
        setHasEnded(false);
      }
      try {
        const playPromise = video.play();
        if (playPromise && typeof playPromise.catch === "function") {
          playPromise.catch(() => {
            setIsPlaying(false);
          });
        }
      } catch {
        setIsPlaying(false);
      }
    },
    [duration, hasEnded],
  );

  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (isPlaying) {
      video.pause();
    } else {
      playVideo(hasEnded);
    }
  }, [hasEnded, isPlaying, playVideo]);

  const handleLastSourceError = useCallback(() => {
    const video = videoRef.current;
    if (
      !video
      || video.networkState === HTMLMediaElement.NETWORK_NO_SOURCE
      || video.readyState === 0
    ) {
      setIsPlaying(false);
      setHasEnded(false);
      setFallbackState({ key: mediaKey, level: "poster" });
    }
  }, [mediaKey]);

  const handleVideoError = useCallback(
    (event: SyntheticEvent<HTMLVideoElement>) => {
      // 忽略子 <source> 冒泡上来的 error（由末位 <source> 的 handleLastSourceError 兜底），避免首位 WebM 失败时提前放弃 MP4 回退。
      if (event.target !== event.currentTarget) return;
      setIsPlaying(false);
      setHasEnded(false);
      setFallbackState({ key: mediaKey, level: "poster" });
    },
    [mediaKey],
  );

  const progressPercent = duration > 0 ? Math.min(100, Math.max(0, (currentTime / duration) * 100)) : 0;

  return (
    <div
      className={[
        "feature-guide-player",
        `feature-guide-player--${variant}`,
        className,
      ]
        .filter(Boolean)
        .join(" ")}
      data-guide-id={guideId}
      data-guide-stage={stage}
    >
      {variant === "inline" && onDismiss ? (
        <div className="feature-guide-player__inline-head">
          <span className="feature-guide-player__eyebrow">功能演示 · {meta.title}</span>
          <IconButton
            icon="close"
            size="sm"
            aria-label="收起功能演示"
            onClick={onDismiss}
          />
        </div>
      ) : null}

      <div className="feature-guide-stage">
        {stage === "video" && media ? (
          <>
            <video
              key={mediaKey}
              ref={videoRef}
              className="feature-guide-video"
              muted
              playsInline
              preload="metadata"
              poster={media.posterUrl}
              aria-label={`${meta.title}功能演示视频`}
              onClick={togglePlay}
              onError={handleVideoError}
              onLoadedMetadata={(event) => {
                const dur = event.currentTarget.duration;
                if (Number.isFinite(dur) && dur > 0) setDuration(dur);
              }}
              onDurationChange={(event) => {
                const dur = event.currentTarget.duration;
                if (Number.isFinite(dur) && dur > 0) setDuration(dur);
              }}
              onTimeUpdate={(event) => {
                const time = event.currentTarget.currentTime;
                if (Number.isFinite(time) && time >= 0) setCurrentTime(time);
              }}
              onPlay={() => {
                setIsPlaying(true);
                setHasEnded(false);
              }}
              onPause={() => {
                setIsPlaying(false);
              }}
              onEnded={() => {
                setIsPlaying(false);
                setHasEnded(true);
                const dur = videoRef.current?.duration;
                if (typeof dur === "number" && Number.isFinite(dur) && dur > 0) {
                  setCurrentTime(dur);
                }
              }}
            >
              <source src={media.webmUrl} type="video/webm" />
              <source src={media.mp4Url} type="video/mp4" onError={handleLastSourceError} />
            </video>

            {hasEnded && !isPlaying ? (
              <div className="feature-guide-stage__overlay">
                <button
                  type="button"
                  className="feature-guide-replay-overlay"
                  onClick={() => playVideo(true)}
                >
                  <Icon name="refresh" size={16} />
                  <span>重新播放</span>
                </button>
              </div>
            ) : null}
          </>
        ) : stage === "poster" && media ? (
          <div className="feature-guide-poster" data-testid="feature-guide-fallback-poster">
            <img
              className="feature-guide-poster__img"
              src={media.posterUrl}
              alt={`${meta.title}功能示意图`}
              onError={() => setFallbackState({ key: mediaKey, level: "card" })}
            />
          </div>
        ) : (
          <div className="feature-guide-card" data-testid="feature-guide-fallback-card">
            <span className="feature-guide-card__eyebrow">功能要点</span>
            <h3 className="feature-guide-card__title">{meta.title}</h3>
            <p className="feature-guide-card__tagline">{meta.tagline}</p>
            <ul className="feature-guide-card__list">
              {meta.highlights.map((point) => (
                <li key={point} className="feature-guide-card__item">
                  <span className="feature-guide-card__dot" aria-hidden="true" />
                  <span>{point}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      {stage === "video" ? (
        <div className="feature-guide-controls" role="group" aria-label="演示视频控制">
          <button
            type="button"
            className="feature-guide-ctrl-btn"
            aria-label={isPlaying ? "暂停" : "播放"}
            title={isPlaying ? "暂停" : "播放"}
            onClick={togglePlay}
          >
            <Icon name={isPlaying ? "pause" : "play"} size={14} />
          </button>

          <input
            type="range"
            className="feature-guide-scrubber"
            aria-label="播放进度"
            min={0}
            max={duration > 0 ? duration : 100}
            step={0.1}
            value={duration > 0 ? Math.min(currentTime, duration) : 0}
            disabled={duration <= 0}
            aria-valuetext={`${formatGuideTime(currentTime)} / ${formatGuideTime(duration)}`}
            style={{ ["--guide-progress" as string]: `${progressPercent}%` }}
            onChange={(event) => {
              const nextTime = Number(event.currentTarget.value);
              if (!Number.isFinite(nextTime)) return;
              setCurrentTime(nextTime);
              if (duration > 0 && nextTime < duration) {
                setHasEnded(false);
              }
              if (videoRef.current) {
                try {
                  videoRef.current.currentTime = nextTime;
                } catch {
                  // Ignore seek errors on unready media.
                }
              }
            }}
          />

          <span className="feature-guide-time">
            {formatGuideTime(currentTime)} / {formatGuideTime(duration)}
          </span>

          <button
            type="button"
            className="feature-guide-ctrl-btn"
            aria-label="重新播放"
            title="重新播放"
            onClick={() => playVideo(true)}
          >
            <Icon name="refresh" size={14} />
          </button>
        </div>
      ) : null}
    </div>
  );
}
