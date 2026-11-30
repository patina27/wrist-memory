import React, { useEffect, useImperativeHandle, useRef, useState } from "react";
import { type AudioChunkInfo, formatDuration } from "../lib/api";

export interface GaplessPlayerHandle {
  seekToGlobalMs: (globalMs: number, autoPlay?: boolean) => void;
}

interface Props {
  chunks: AudioChunkInfo[];
  totalDurationMs: number;
  audioDeleted: boolean;
  onTimeUpdateMs: (globalMs: number) => void;
}

const SPEEDS = [1, 1.25, 1.5, 2];

export const GaplessChunkPlayer = React.forwardRef<GaplessPlayerHandle, Props>(
  ({ chunks, totalDurationMs, audioDeleted, onTimeUpdateMs }, ref) => {
    const playableChunks = chunks.filter((c) => !c.audioDeleted && c.audioUrl);
    const audioRef = useRef<HTMLAudioElement | null>(null);
    const pendingOffsetSecRef = useRef<number | null>(null);
    const pendingPlayRef = useRef<boolean>(false);

    const [activeIdx, setActiveIdx] = useState(0);
    const [playing, setPlaying] = useState(false);
    const [globalMs, setGlobalMs] = useState(0);
    const [speedIdx, setSpeedIdx] = useState(0);

    const effectiveTotalMs =
      totalDurationMs ||
      playableChunks.reduce((acc, c) => Math.max(acc, c.chunkStartMs + c.durationMs), 0);

    const currentChunk = playableChunks[activeIdx];

    const seekToGlobalMs = (targetMs: number, autoPlay = true) => {
      if (playableChunks.length === 0) return;
      const clamped = Math.max(0, Math.min(targetMs, effectiveTotalMs || targetMs));

      let targetIdx = playableChunks.length - 1;
      for (let i = 0; i < playableChunks.length; i++) {
        const ch = playableChunks[i];
        const chEnd = ch.chunkStartMs + ch.durationMs;
        if (clamped < chEnd || i === playableChunks.length - 1) {
          targetIdx = i;
          break;
        }
      }

      const targetChunk = playableChunks[targetIdx];
      const offsetSec = Math.max(0, (clamped - targetChunk.chunkStartMs) / 1000);
      setGlobalMs(clamped);
      onTimeUpdateMs(clamped);

      const el = audioRef.current;
      if (targetIdx === activeIdx && el) {
        el.currentTime = offsetSec;
        if (autoPlay) {
          el.play().catch(() => {});
        }
      } else {
        pendingOffsetSecRef.current = offsetSec;
        pendingPlayRef.current = autoPlay;
        setActiveIdx(targetIdx);
      }
    };

    useImperativeHandle(ref, () => ({ seekToGlobalMs }));

    useEffect(() => {
      const el = audioRef.current;
      if (!el) return;
      el.playbackRate = SPEEDS[speedIdx];
    }, [speedIdx, activeIdx]);

    if (audioDeleted || playableChunks.length === 0) {
      return (
        <div className="player-bar">
          <span className="muted">
            {audioDeleted
              ? "Raw audio was deleted (Bee Privacy Mode). Transcript and summary remain available."
              : "Audio chunks are not yet ready for playback."}
          </span>
        </div>
      );
    }

    const handleLoadedMetadata = () => {
      const el = audioRef.current;
      if (!el) return;
      el.playbackRate = SPEEDS[speedIdx];
      if (pendingOffsetSecRef.current !== null) {
        el.currentTime = pendingOffsetSecRef.current;
        pendingOffsetSecRef.current = null;
      }
      if (pendingPlayRef.current) {
        pendingPlayRef.current = false;
        el.play().catch(() => {});
      }
    };

    const handleTimeUpdate = () => {
      const el = audioRef.current;
      if (!el || !currentChunk) return;
      const currentGlobal =
        currentChunk.chunkStartMs + Math.round(el.currentTime * 1000);
      setGlobalMs(currentGlobal);
      onTimeUpdateMs(currentGlobal);
    };

    const handleEnded = () => {
      if (activeIdx + 1 < playableChunks.length) {
        pendingOffsetSecRef.current = 0;
        pendingPlayRef.current = true;
        setActiveIdx(activeIdx + 1);
      } else {
        setPlaying(false);
      }
    };

    const togglePlay = () => {
      const el = audioRef.current;
      if (!el) return;
      if (el.paused) {
        el.play().catch(() => {});
      } else {
        el.pause();
      }
    };

    return (
      <div className="player-bar">
        <audio
          ref={audioRef}
          src={currentChunk?.audioUrl ?? undefined}
          preload="metadata"
          onLoadedMetadata={handleLoadedMetadata}
          onTimeUpdate={handleTimeUpdate}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={handleEnded}
        />
        <div className="player-controls">
          <button className="btn btn-primary btn-sm" onClick={togglePlay}>
            {playing ? "Pause" : "Play"}
          </button>
          <button
            className="btn btn-sm"
            onClick={() => seekToGlobalMs(globalMs - 15000, playing)}
          >
            -15s
          </button>
          <button
            className="btn btn-sm"
            onClick={() => seekToGlobalMs(globalMs + 15000, playing)}
          >
            +15s
          </button>
          <span className="timestamp-chip">{formatDuration(globalMs)}</span>
          <input
            className="player-scrubber"
            type="range"
            min={0}
            max={Math.max(effectiveTotalMs, 1000)}
            value={Math.min(globalMs, Math.max(effectiveTotalMs, 1000))}
            onChange={(e) => seekToGlobalMs(Number(e.target.value), playing)}
            aria-label="Playback position"
          />
          <span className="muted">{formatDuration(effectiveTotalMs)}</span>
          <button
            className="btn btn-sm"
            onClick={() => setSpeedIdx((speedIdx + 1) % SPEEDS.length)}
            title="Playback speed"
          >
            {SPEEDS[speedIdx]}x
          </button>
          {playableChunks.length > 1 && (
            <span className="badge">
              Chunk {activeIdx + 1}/{playableChunks.length}
            </span>
          )}
        </div>
      </div>
    );
  }
);

GaplessChunkPlayer.displayName = "GaplessChunkPlayer";
