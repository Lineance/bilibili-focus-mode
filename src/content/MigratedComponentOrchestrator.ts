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

  constructor(private styleInjector: StyleInjector) {}

  applyAppearance(config: AppearanceEnhancementConfig): void {
    if (!config.enabled) {
      this.styleInjector.removeNamed('appearance-enhancement');
      return;
    }

    const css = this.appearanceGenerator.generate(config);
    if (css) {
      this.styleInjector.injectNamed('appearance-enhancement', css);
      logger.debug('MigratedOrchestrator', 'Appearance enhancement applied');
    } else {
      this.styleInjector.removeNamed('appearance-enhancement');
    }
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

    logger.debug('MigratedOrchestrator', 'Video player enhancement applied:', config);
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
    this.speedController.disable();
  }
}
