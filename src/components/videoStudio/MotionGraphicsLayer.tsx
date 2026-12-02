import React from 'react';
import { interpolate, spring, useVideoConfig } from 'remotion';
import type { MotionGraphicsConfig } from '../../types/videoStudio';

interface MotionGraphicsLayerProps {
  config: MotionGraphicsConfig;
  frame: number;
  fps: number;
  hasCustomAsset?: boolean;
}

export const MotionGraphicsLayer: React.FC<MotionGraphicsLayerProps> = ({
  config,
  frame,
  fps,
  hasCustomAsset = false,
}) => {
  const { width, height } = useVideoConfig();
  const unit = Math.min(width, height);
  const s = unit / 1080;
  const isPortrait = height > width;

  const enterProgress = spring({
    frame,
    fps,
    config: { damping: 16, stiffness: 120, mass: 0.7 },
  });

  const slideY = interpolate(enterProgress, [0, 1], [Math.round(32 * s), 0]);
  const opacity = interpolate(frame, [0, Math.min(12, fps * 0.4)], [0, 1], {
    extrapolateRight: 'clamp',
  });

  const highlightSet = new Set(
    (config.highlightWords || []).map((w) => w.toLowerCase().trim()).filter(Boolean)
  );

  const renderKineticHeadline = (text: string) => {
    const words = text.split(/\s+/);
    return words.map((word, idx) => {
      const clean = word.replace(/[^a-zA-Z0-9-]/g, '').toLowerCase();
      const isHighlighted =
        highlightSet.has(clean) ||
        Array.from(highlightSet).some((hw) => hw.split(/\s+/).includes(clean));
      return (
        <span
          key={`${word}-${idx}`}
          style={{
            color: isHighlighted ? config.accentColor : '#f4f4f5',
            marginRight: '0.26em',
            display: 'inline-block',
          }}
        >
          {word}
        </span>
      );
    });
  };

  // Enforce safe margins inside YT Shorts / IG Reels UI chrome:
  // Top >= 7.5% (below progress bar & watermark), right >= 10% on portrait (away from like/comment rail),
  // bottom >= 35% on portrait (above subtitle box & platform caption chrome).
  const padTop = Math.round(height * (isPortrait ? 0.078 : 0.1));
  const padLeft = Math.round(width * 0.06);
  const padRight = Math.round(width * (isPortrait ? 0.105 : 0.06));
  const padBottom = Math.round(height * (isPortrait ? 0.35 : 0.22));
  const contentMaxW = Math.round(width - padLeft - padRight);

  return (
    <div
      style={{
        position: 'absolute',
        inset: 0,
        padding: `${padTop}px ${padRight}px ${padBottom}px ${padLeft}px`,
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        pointerEvents: 'none',
        opacity,
        transform: `translateY(${slideY}px)`,
        zIndex: 5,
      }}
    >
      {/* Top Editorial Block */}
      <div style={{ maxWidth: contentMaxW }}>
        {config.kicker && (
          <div
            style={{
              fontFamily: 'JetBrains Mono, monospace',
              fontSize: Math.max(13, Math.round(24 * s)),
              letterSpacing: '0.16em',
              textTransform: 'uppercase',
              color: config.accentColor,
              marginBottom: Math.round(14 * s),
              fontWeight: 600,
            }}
          >
            {config.kicker}
          </div>
        )}

        <h1
          style={{
            fontFamily: 'Plus Jakarta Sans, sans-serif',
            fontSize: Math.max(26, Math.round((isPortrait ? 62 : 52) * s)),
            lineHeight: 1.08,
            fontWeight: 800,
            margin: 0,
            letterSpacing: '-0.025em',
            textShadow: '0 8px 32px rgba(0,0,0,0.72)',
          }}
        >
          {renderKineticHeadline(config.headline)}
        </h1>

        {config.subheadline && (
          <p
            style={{
              fontFamily: 'Manrope, sans-serif',
              fontSize: Math.max(15, Math.round(30 * s)),
              lineHeight: 1.34,
              color: '#e4e4e7',
              marginTop: Math.round(16 * s),
              maxWidth: Math.round(contentMaxW * 0.94),
              fontWeight: 500,
              textShadow: '0 4px 16px rgba(0,0,0,0.65)',
            }}
          >
            {config.subheadline}
          </p>
        )}

        {config.kpiValue && (
          <div
            style={{
              marginTop: Math.round(22 * s),
              display: 'inline-flex',
              alignItems: 'baseline',
              flexWrap: 'wrap',
              gap: Math.round(16 * s),
              padding: `${Math.round(14 * s)}px ${Math.round(22 * s)}px`,
              borderRadius: Math.round(16 * s),
              backgroundColor: 'rgba(17, 17, 23, 0.88)',
              border: `${Math.max(1.5, Math.round(2 * s))}px solid ${config.accentColor}`,
              maxWidth: contentMaxW,
            }}
          >
            <span
              style={{
                fontFamily: 'JetBrains Mono, monospace',
                fontSize: Math.max(22, Math.round(52 * s)),
                fontWeight: 700,
                color: config.accentColor,
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              {config.kpiValue}
            </span>
            {config.kpiLabel && (
              <span
                style={{
                  fontFamily: 'Manrope, sans-serif',
                  fontSize: Math.max(14, Math.round(24 * s)),
                  color: '#e4e4e7',
                  fontWeight: 600,
                }}
              >
                {config.kpiLabel}
              </span>
            )}
          </div>
        )}
      </div>

      {/* Middle Data Visualization / Comparison / Timeline / Continuous Visual Beat Card */}
      {config.chartType !== 'none' ? (
        <div
          style={{
            width: hasCustomAsset && isPortrait ? '56%' : '100%',
            maxWidth: contentMaxW,
            padding: Math.round(26 * s),
            borderRadius: Math.round(22 * s),
            backgroundColor: 'rgba(13, 13, 18, 0.88)',
            border: '2px solid rgba(255,255,255,0.14)',
            boxShadow: '0 24px 60px rgba(0,0,0,0.55)',
          }}
        >
          {config.chartType === 'bar' &&
            config.chartData &&
            config.chartData.length > 0 && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'flex-end',
                  gap: Math.round(20 * s),
                  height: Math.round(200 * s),
                }}
              >
                {config.chartData.map((item, idx) => {
                  const barGrow = spring({
                    frame: Math.max(0, frame - idx * 4),
                    fps,
                    config: { damping: 14, stiffness: 110 },
                  });
                  const liveBob = Math.sin((frame / Math.max(1, fps)) * 3.2 + idx) * 4 * s;
                  const barHeight = Math.max(
                    Math.round(16 * s),
                    (item.value / 100) * Math.round(145 * s) * barGrow + liveBob
                  );
                  return (
                    <div
                      key={item.label}
                      style={{
                        flex: 1,
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        justifyContent: 'flex-end',
                        height: '100%',
                      }}
                    >
                      <span
                        style={{
                          fontFamily: 'JetBrains Mono, monospace',
                          fontSize: Math.max(12, Math.round(22 * s)),
                          color: '#fafafa',
                          marginBottom: Math.round(8 * s),
                          fontVariantNumeric: 'tabular-nums',
                        }}
                      >
                        {Math.round(item.value * barGrow)}%
                      </span>
                      <div
                        style={{
                          width: '100%',
                          height: barHeight,
                          borderRadius: Math.round(10 * s),
                          backgroundColor:
                            idx === config.chartData!.length - 1 ? config.accentColor : '#3f3f46',
                        }}
                      />
                      <span
                        style={{
                          marginTop: Math.round(10 * s),
                          fontFamily: 'Manrope, sans-serif',
                          fontSize: Math.max(12, Math.round(20 * s)),
                          color: '#a1a1aa',
                          fontWeight: 600,
                        }}
                      >
                        {item.label}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}

          {config.chartType === 'line' &&
            config.chartData &&
            config.chartData.length > 0 && (() => {
              const pts = config.chartData!;
              const w = 820;
              const h = 210;
              const padX = 56;
              const padY = 28;
              const drawFrac = interpolate(frame, [0, Math.min(24, fps * 0.8)], [0, 1], {
                extrapolateRight: 'clamp',
              });
              const coords = pts.map((pt, i) => {
                const x = padX + (i / Math.max(1, pts.length - 1)) * (w - padX * 2);
                const y = h - padY - (Math.max(0, Math.min(100, pt.value)) / 100) * (h - padY * 2) * drawFrac;
                return { x, y, pt };
              });
              const polylineStr = coords.map((c) => `${c.x},${c.y}`).join(' ');
              const areaStr = `${coords[0].x},${h - padY} ${polylineStr} ${coords[coords.length - 1].x},${h - padY}`;
              const t = frame / Math.max(1, fps);
              return (
                <div>
                  <svg width="100%" viewBox={`0 0 ${w} ${h + 44}`} style={{ overflow: 'visible' }}>
                    <defs>
                      <linearGradient id="lineAreaFill" x1="0%" y1="0%" x2="0%" y2="100%">
                        <stop offset="0%" stopColor={config.accentColor} stopOpacity="0.34" />
                        <stop offset="100%" stopColor={config.accentColor} stopOpacity="0.02" />
                      </linearGradient>
                    </defs>
                    <polygon points={areaStr} fill="url(#lineAreaFill)" />
                    <polyline
                      points={polylineStr}
                      fill="none"
                      stroke={config.accentColor}
                      strokeWidth={6}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                    {coords.map((c, idx) => (
                      <g key={c.pt.label}>
                        <circle
                          cx={c.x}
                          cy={c.y}
                          r={idx === coords.length - 1 ? 11 + Math.sin(t * 5) * 2.5 : 8}
                          fill="#fafafa"
                          stroke={config.accentColor}
                          strokeWidth={4}
                        />
                        <text
                          x={c.x}
                          y={c.y - 18}
                          textAnchor="middle"
                          fill="#fafafa"
                          fontSize="22"
                          fontWeight="700"
                          fontFamily="JetBrains Mono, monospace"
                        >
                          {Math.round(c.pt.value * drawFrac)}%
                        </text>
                        <text
                          x={c.x}
                          y={h + 24}
                          textAnchor="middle"
                          fill="#a1a1aa"
                          fontSize="22"
                          fontWeight="600"
                          fontFamily="Manrope, sans-serif"
                        >
                          {c.pt.label}
                        </text>
                      </g>
                    ))}
                  </svg>
                </div>
              );
            })()}

          {config.chartType === 'comparison' &&
            config.comparisonLeft &&
            config.comparisonRight && (
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: Math.round(20 * s) }}>
                <div
                  style={{
                    padding: Math.round(18 * s),
                    borderRadius: Math.round(14 * s),
                    backgroundColor: 'rgba(239, 68, 68, 0.08)',
                    border: '1px solid rgba(239, 68, 68, 0.35)',
                  }}
                >
                  <div
                    style={{
                      fontSize: Math.max(13, Math.round(23 * s)),
                      fontWeight: 700,
                      color: '#fca5a5',
                      marginBottom: Math.round(10 * s),
                    }}
                  >
                    {config.comparisonLeft.label}
                  </div>
                  {config.comparisonLeft.points.map((pt) => (
                    <div
                      key={pt}
                      style={{
                        fontSize: Math.max(12, Math.round(21 * s)),
                        color: '#d4d4d8',
                        marginBottom: Math.round(6 * s),
                      }}
                    >
                      - {pt}
                    </div>
                  ))}
                </div>
                <div
                  style={{
                    padding: Math.round(18 * s),
                    borderRadius: Math.round(14 * s),
                    backgroundColor: 'rgba(16, 185, 129, 0.08)',
                    border: '1px solid rgba(16, 185, 129, 0.4)',
                  }}
                >
                  <div
                    style={{
                      fontSize: Math.max(13, Math.round(23 * s)),
                      fontWeight: 700,
                      color: '#6ee7b7',
                      marginBottom: Math.round(10 * s),
                    }}
                  >
                    {config.comparisonRight.label}
                  </div>
                  {config.comparisonRight.points.map((pt) => (
                    <div
                      key={pt}
                      style={{
                        fontSize: Math.max(12, Math.round(21 * s)),
                        color: '#fafafa',
                        marginBottom: Math.round(6 * s),
                      }}
                    >
                      + {pt}
                    </div>
                  ))}
                </div>
              </div>
            )}

          {(config.chartType === 'timeline' || config.chartType === 'flowchart') &&
            config.timelineSteps && (() => {
              const activeIdx = Math.floor((frame / Math.max(1, fps * 1.6)) % config.timelineSteps!.length);
              return (
                <div style={{ display: 'flex', flexDirection: 'column', gap: Math.round(14 * s) }}>
                  {config.timelineSteps.map((st, idx) => {
                    const isFocused = idx === activeIdx;
                    return (
                      <div
                        key={st.step}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: Math.round(18 * s),
                          padding: `${Math.round(12 * s)}px ${Math.round(16 * s)}px`,
                          borderRadius: Math.round(12 * s),
                          backgroundColor: isFocused ? 'rgba(245, 158, 11, 0.14)' : '#18181f',
                          border: `2px solid ${isFocused ? config.accentColor : '#27272a'}`,
                        }}
                      >
                        <span
                          style={{
                            fontFamily: 'JetBrains Mono, monospace',
                            fontSize: Math.max(12, Math.round(22 * s)),
                            fontWeight: 700,
                            color: config.accentColor,
                            minWidth: Math.round(74 * s),
                          }}
                        >
                          {st.step}
                        </span>
                        <span
                          style={{
                            fontSize: Math.max(13, Math.round(24 * s)),
                            color: '#f4f4f5',
                            fontWeight: 600,
                          }}
                        >
                          {st.detail}
                        </span>
                      </div>
                    );
                  })}
                </div>
              );
            })()}
        </div>
      ) : !hasCustomAsset ? (
        /* Continuous animated visual equalizer badge so middle frame never looks empty when chartType === 'none' */
        <div
          style={{
            width: '100%',
            maxWidth: Math.min(contentMaxW, Math.round(640 * s)),
            padding: `${Math.round(16 * s)}px ${Math.round(22 * s)}px`,
            borderRadius: Math.round(18 * s),
            backgroundColor: 'rgba(13, 13, 18, 0.78)',
            border: '1px solid rgba(255,255,255,0.14)',
            display: 'flex',
            alignItems: 'center',
            gap: Math.round(16 * s),
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: Math.round(5 * s), height: Math.round(44 * s) }}>
            {Array.from({ length: 12 }).map((_, idx) => {
              const t = frame / Math.max(1, fps);
              const h = (12 + Math.abs(Math.sin(t * 7 + idx * 0.65)) * 30) * s;
              return (
                <div
                  key={idx}
                  style={{
                    width: Math.max(4, Math.round(7 * s)),
                    height: h,
                    borderRadius: 99,
                    backgroundColor: config.accentColor,
                    opacity: 0.88,
                  }}
                />
              );
            })}
          </div>
          <div
            style={{
              fontFamily: 'Manrope, sans-serif',
              fontSize: Math.max(13, Math.round(22 * s)),
              fontWeight: 600,
              color: '#e4e4e7',
            }}
          >
            {config.calloutBadge || config.subheadline || config.kicker || 'Studio Release Breakdown'}
          </div>
        </div>
      ) : null}
    </div>
  );
};
