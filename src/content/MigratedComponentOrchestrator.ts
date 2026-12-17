import type {
  AppearanceEnhancementConfig,
  LiveEnhancementConfig,
  VideoPlayerEnhancementConfig,
} from '@core/types';
import { StyleInjector } from './services/StyleInjector';
import { SpeedController } from './services/SpeedController';
import { AppearanceCSSGenerator } from '@core/services/css/migrated/AppearanceCSSGenerator';
import { logger } from '@core/utils/logger';
import {
  CSS_HIDE_PLAYER_BLUR,
  CSS_REMOVE_WATERMARK,
} from '@core/services/css/migrated/css-constants';

export class MigratedComponentOrchestrator {
  private appearanceGenerator = new AppearanceCSSGenerator();
  private maskPanelObserver: MutationObserver | null = null;
  private speedController = new SpeedController();
  private autoWideTimer: ReturnType<typeof setTimeout> | null = null;
  private playerHeightObserver: ResizeObserver | null = null;
  private playerHeightRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private syncedPlayer: Element | null = null;
  private darkModeQuery: MediaQueryList | null = null;
  private darkModeListener: ((e: MediaQueryListEvent) => void) | null = null;

  constructor(private styleInjector: StyleInjector) {}

  applyAppearance(config: AppearanceEnhancementConfig | undefined): void {
    if (!config?.enabled) {
      this.styleInjector.removeNamed('appearance-enhancement');
      this.stopAutoDarkMode();
      return;
    }

    const css = this.appearanceGenerator.generate(config);
    if (css) {
      this.styleInjector.injectNamed('appearance-enhancement', css);
      logger.debug('MigratedOrchestrator', 'Appearance enhancement applied');
    } else {
      this.styleInjector.removeNamed('appearance-enhancement');
    }

    if (config.autoDarkMode) {
      this.startAutoDarkMode();
    } else {
      this.stopAutoDarkMode();
    }
  }

  /**
   * 跟随系统深色偏好,驱动 B 站原生深色开关(html[data-dark="true"])。
   * 属性由扩展设置/移除,用户在 B 站手动切换会被下一次同步覆盖——这正是
   * "自动"的语义;关闭本选项后恢复 B 站自己的偏好。
   */
  private startAutoDarkMode(): void {
    if (this.darkModeQuery) return;
    const query = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = (): void => {
      if (query.matches) {
        document.documentElement.setAttribute('data-dark', 'true');
      } else {
        document.documentElement.removeAttribute('data-dark');
      }
    };
    apply();
    this.darkModeQuery = query;
    this.darkModeListener = apply;
    query.addEventListener('change', apply);
  }

  private stopAutoDarkMode(): void {
    if (this.darkModeQuery && this.darkModeListener) {
      this.darkModeQuery.removeEventListener('change', this.darkModeListener);
    }
    this.darkModeQuery = null;
    this.darkModeListener = null;
    document.documentElement.removeAttribute('data-dark');
  }

  applyLiveEnhancement(config: LiveEnhancementConfig): void {
    if (!config.enabled) {
      this.styleInjector.removeNamed('live-enhancement');
      this.stopMaskPanelRemoval();
      return;
    }

    const rules: string[] = [];
    if (config.hidePlayerBlur) rules.push(CSS_HIDE_PLAYER_BLUR);
    if (config.removeWatermark) rules.push(CSS_REMOVE_WATERMARK);

    if (rules.length > 0) {
      this.styleInjector.injectNamed('live-enhancement', rules.join('\n'));
    } else {
      this.styleInjector.removeNamed('live-enhancement');
    }

    if (config.removeMaskPanel) {
      this.startMaskPanelRemoval();
    } else {
      this.stopMaskPanelRemoval();
    }
  }

  applyVideoPlayerEnhancement(config: VideoPlayerEnhancementConfig): void {
    if (!config.enabled) {
      this.speedController.disable();
      return;
    }

    if (config.extendSpeed) {
      this.speedController.enableExtendedSpeed(0.0625, 16);
    }

    if (config.rememberSpeed) {
      this.speedController.enableSpeedMemory();
    }

    this.startAutoWideScreen();
    this.startPlayerHeightSync();

    logger.debug('MigratedOrchestrator', 'Video player enhancement applied:', config);
  }

  /**
   * 把播放器实际高度同步到 --bfm-player-height,静态 CSS 用它把合集面板的
   * 高度与播放器对齐(顶边同右栏起点、底边同播放器底边)。
   */
  private startPlayerHeightSync(): void {
    document.documentElement.classList.add('bfm-player-enhanced');
    const player =
      document.querySelector('.bpx-player-primary-area') ||
      document.querySelector('.bpx-player-container');
    if (!player) {
      // 播放器未挂载:轮询等待(已有等待继续,避免重复轮询)
      if (!this.playerHeightRetryTimer && !this.playerHeightObserver) {
        let tries = 0;
        const attach = (): void => {
          const found =
            document.querySelector('.bpx-player-primary-area') ||
            document.querySelector('.bpx-player-container');
          if (found) {
            this.playerHeightRetryTimer = null;
            this.startPlayerHeightSync();
            return;
          }
          if (++tries < 30) {
            this.playerHeightRetryTimer = setTimeout(attach, 1000);
          } else {
            this.playerHeightRetryTimer = null;
          }
        };
        this.playerHeightRetryTimer = setTimeout(attach, 1000);
      }
      return;
    }

    if (this.playerHeightObserver && this.syncedPlayer !== player) {
      // SPA 换视频:观察节点更换
      this.playerHeightObserver.disconnect();
      this.playerHeightObserver = null;
    }
    if (!this.playerHeightObserver) {
      this.syncedPlayer = player;
      this.playerHeightObserver = new ResizeObserver(() => this.syncPlayerHeight(player));
      this.playerHeightObserver.observe(player);
    }
    this.syncPlayerHeight(player);
  }

  private syncPlayerHeight(player: Element): void {
    const height = player.getBoundingClientRect().height;
    if (height > 0) {
      document.documentElement.style.setProperty('--bfm-player-height', `${Math.round(height)}px`);
    }
  }

  private stopPlayerHeightSync(): void {
    if (this.playerHeightRetryTimer) {
      clearTimeout(this.playerHeightRetryTimer);
      this.playerHeightRetryTimer = null;
    }
    if (this.playerHeightObserver) {
      this.playerHeightObserver.disconnect();
      this.playerHeightObserver = null;
    }
    this.syncedPlayer = null;
    document.documentElement.classList.remove('bfm-player-enhanced');
    document.documentElement.style.removeProperty('--bfm-player-height');
  }

  /**
   * 无合集/多P面板的视频自动进入宽屏。播放器 DOM 晚于内容脚本就绪,轮询等待;
   * 已在宽屏(用户手动选择)时不重复触发。
   */
  private startAutoWideScreen(): void {
    if (this.autoWideTimer) clearTimeout(this.autoWideTimer);
    let tries = 0;
    const tick = (): void => {
      const container = document.querySelector('.bpx-player-container');
      const wideButton = document.querySelector<HTMLElement>('.bpx-player-ctrl-wide');
      if (!container || !wideButton) {
        if (++tries < 30) {
          this.autoWideTimer = setTimeout(tick, 1000);
        } else {
          this.autoWideTimer = null;
        }
        return;
      }
      this.autoWideTimer = null;
      const alreadyWide = container.getAttribute('data-screen') === 'wide' ||
        container.classList.contains('bpx-player-screenmode');
      if (!alreadyWide && !document.querySelector('.video-pod')) {
        wideButton.click();
      }
    };
    tick();
  }

  private startMaskPanelRemoval(): void {
    if (this.maskPanelObserver) return;

    this.maskPanelObserver = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (node instanceof HTMLElement) {
            if (node.id === 'web-player-module-area-mask-panel' ||
                node.classList?.contains('player-mask-panel')) {
              node.remove();
            }
          }
        }
      }
    });

    this.maskPanelObserver.observe(document.body, {
      childList: true,
      subtree: true,
    });

    logger.debug('MigratedOrchestrator', 'Mask panel removal started');
  }

  private stopMaskPanelRemoval(): void {
    if (this.maskPanelObserver) {
      this.maskPanelObserver.disconnect();
      this.maskPanelObserver = null;
      logger.debug('MigratedOrchestrator', 'Mask panel removal stopped');
    }
  }

  cleanup(): void {
    this.styleInjector.removeNamed('appearance-enhancement');
    this.styleInjector.removeNamed('live-enhancement');
    this.stopMaskPanelRemoval();
    if (this.autoWideTimer) {
      clearTimeout(this.autoWideTimer);
      this.autoWideTimer = null;
    }
    this.stopPlayerHeightSync();
    this.speedController.disable();
  }
}
