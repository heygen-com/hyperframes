import { AGENT_LOGO_ROW, AgentBrandMark, type LogoBrandName } from "./agentBrands";
import { CARD_MEDIA } from "./cardMedia";
import { BUB_POS, PIN_POS, type CardStageElements } from "./cardStageTypes";

interface DesktopAppCardStageProps {
  agentLogo: LogoBrandName | null;
  stageRef: React.RefObject<CardStageElements>;
  onDownload: () => void;
}

/** Presentational 5-scene visual stage inside DesktopAppCard. */
export function DesktopAppCardStage({ agentLogo, stageRef, onDownload }: DesktopAppCardStageProps) {
  const brands = agentLogo ? [agentLogo] : AGENT_LOGO_ROW;
  const s = stageRef.current;

  return (
    <div
      className="hf-dc-vis"
      data-testid="desktop-app-card-stage"
      onClick={onDownload}
      role="presentation"
    >
      {/* Scene 0: coding agent logos */}
      <div
        ref={(el) => {
          s.layerP = el;
        }}
        className="hf-dc-layer hf-dc-layer-p"
      >
        <div className="hf-dc-logos">
          {brands.map((brand) => (
            <span key={brand} className={agentLogo ? "hf-dc-app-tile hf-dc-big" : "hf-dc-app-tile"}>
              <AgentBrandMark brand={brand} />
            </span>
          ))}
        </div>
      </div>

      {/* Scene 1: Desktop editor with Draw / Comment & typed bubble */}
      <div
        ref={(el) => {
          s.layerA = el;
        }}
        className="hf-dc-layer"
      >
        <div
          ref={(el) => {
            s.camA = el;
          }}
          className="hf-dc-cam hf-dc-editor"
        >
          <img src={CARD_MEDIA.editorFrame} alt="" className="hf-dc-editor-frame" />
          <div className="hf-dc-editor-dock" aria-hidden="true">
            <button type="button" tabIndex={-1} className="hf-dc-editor-tool" data-active="false">
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
              >
                <path d="M8.5 7.5l11 5.5-5.2 1.6-1.6 5.2z" />
              </svg>
              <span>Select</span>
            </button>
            <button
              ref={(el) => {
                s.drawBtn = el;
              }}
              type="button"
              tabIndex={-1}
              className="hf-dc-editor-tool"
              data-active="false"
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
              >
                <path d="M15 4l4 4-9.5 9.5L4 19l1.5-5.5z" />
              </svg>
              <span>Draw</span>
            </button>
            <button
              ref={(el) => {
                s.commentBtn = el;
              }}
              type="button"
              tabIndex={-1}
              className="hf-dc-editor-tool"
              data-active="true"
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
              >
                <path d="M4.5 11.2c0-3.7 3.4-6.2 7.5-6.2s7.5 2.5 7.5 6.2-3.4 6.2-7.5 6.2c-1 0-2-.1-2.9-.4L5.5 18.6l.9-3.3c-1.2-1.1-1.9-2.5-1.9-4.1z" />
              </svg>
              <span>Comment</span>
            </button>
          </div>
          <svg className="hf-dc-ink" width="637" height="637" aria-hidden="true">
            <path
              ref={(el) => {
                s.stroke = el;
              }}
              d="M44 262 C 92 274, 150 266, 204 258 S 278 248, 300 256"
              fill="none"
              stroke="var(--hf-dc-mint)"
              strokeWidth="4.5"
              strokeLinecap="round"
              pathLength={1}
              strokeDasharray="1"
              strokeDashoffset="1"
            />
          </svg>
          <div
            ref={(el) => {
              s.pin = el;
            }}
            className="hf-dc-pin"
            style={{ left: `${PIN_POS.x + 6}px`, top: `${PIN_POS.y - 4}px` }}
          >
            1
          </div>
          <div
            ref={(el) => {
              s.bubble = el;
            }}
            className="hf-dc-bubble"
            style={{ left: `${BUB_POS.x}px`, top: `${BUB_POS.y}px` }}
          >
            <b
              ref={(el) => {
                s.bubbleText = el;
              }}
            />
            <span
              ref={(el) => {
                s.bubbleSend = el;
              }}
              className="hf-dc-send"
            />
          </div>
        </div>
      </div>

      {/* Scenes 2 & 3: Desktop Home (Your Projects + For You motion library) */}
      <div
        ref={(el) => {
          s.layerB = el;
        }}
        className="hf-dc-layer"
      >
        <div
          ref={(el) => {
            s.camB = el;
          }}
          className="hf-dc-cam"
        >
          <div className="hf-dc-home">
            <div className="hf-dc-home-bar" aria-hidden="true">
              <button
                ref={(el) => {
                  s.tabProjects = el;
                }}
                type="button"
                tabIndex={-1}
                className="hf-dc-home-tab"
                data-active="true"
              >
                Your Projects
              </button>
              <button
                ref={(el) => {
                  s.tabForYou = el;
                }}
                type="button"
                tabIndex={-1}
                className="hf-dc-home-tab"
                data-active="false"
              >
                <span>For You</span>
                <span className="hf-dc-home-badge">23</span>
              </button>
            </div>
            {CARD_MEDIA.projects.map((item, i) => (
              <div
                key={item.title}
                ref={(el) => {
                  s.projCards[i] = el;
                }}
                className="hf-dc-home-card"
              >
                <div className="hf-dc-home-thumb">
                  <img src={item.src} alt="" />
                </div>
                <div className="hf-dc-home-title">{item.title}</div>
                <div className="hf-dc-home-meta">{item.meta}</div>
              </div>
            ))}
            {CARD_MEDIA.synced.map((item, i) => (
              <div
                key={item.title}
                ref={(el) => {
                  s.syncCards[i] = el;
                }}
                className="hf-dc-home-card"
                style={{ opacity: 0 }}
              >
                <div className="hf-dc-home-thumb">
                  <img src={item.src} alt="" />
                </div>
                <div className="hf-dc-home-title">{item.title}</div>
                <div className="hf-dc-home-meta">{item.meta}</div>
              </div>
            ))}
            <div
              ref={(el) => {
                s.addBtn = el;
              }}
              className="hf-dc-hover-add"
              aria-hidden="true"
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.4"
              >
                <rect x="2.5" y="4.5" width="9" height="9" rx="2" />
                <path d="M5 2.5h6.5a2 2 0 0 1 2 2V11" />
              </svg>
              <span>Add as inspiration</span>
            </div>
            <div
              ref={(el) => {
                s.wipe = el;
              }}
              className="hf-dc-wipe"
            >
              <video
                ref={(el) => {
                  s.wipeVideo = el;
                }}
                muted
                playsInline
                loop
                preload="metadata"
                src={CARD_MEDIA.kimiResVideo}
              />
            </div>
          </div>
        </div>
      </div>

      {/* Scene 4 payoff: Two-phone A-roll remix */}
      <div
        ref={(el) => {
          s.layerR = el;
        }}
        className="hf-dc-layer hf-dc-layer-r"
      >
        <div
          ref={(el) => {
            s.phRefBox = el;
          }}
          className="hf-dc-phone"
        >
          <video
            muted
            playsInline
            loop
            preload="metadata"
            src={CARD_MEDIA.arollRefVideo}
            poster={CARD_MEDIA.arollRefPoster}
          />
        </div>
        <div
          ref={(el) => {
            s.phResBox = el;
          }}
          className="hf-dc-phone"
        >
          <video
            muted
            playsInline
            loop
            preload="metadata"
            src={CARD_MEDIA.arollResVideo}
            poster={CARD_MEDIA.arollResPoster}
          />
        </div>
        <span
          ref={(el) => {
            s.arrow = el;
          }}
          className="hf-dc-arrow"
          aria-hidden="true"
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 12 12"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M2.5 6h7M6.5 3l3 3-3 3" />
          </svg>
        </span>
      </div>

      {/* Animated pointer cursor */}
      <svg
        ref={(el) => {
          s.cursor = el;
        }}
        className="hf-dc-cursor"
        viewBox="0 0 24 24"
        aria-hidden="true"
      >
        <path
          d="M5 3.4 5 20l4.3-3.9 2.8 6.1 2.6-1.1-2.8-6.1h5.7z"
          fill="var(--hf-dc-cursor-fill)"
          stroke="var(--hf-dc-cursor-stroke)"
          strokeWidth="1.4"
          strokeLinejoin="round"
        />
      </svg>
    </div>
  );
}
