import { MS_PER_SECOND } from '@core/constants';
import { logger } from '@core/utils/logger';
import { getTodayKey, resetQuotaIfNeeded } from '@core/utils/dateUtils';
import type { ProtocolMap } from '@core/protocol';
import type { VideoMetadata } from '@core/types';
import { StorageRepository } from '@core/storage/StorageRepository';
import { VideoMetadataExtractor } from './services/VideoMetadataExtractor';
import { BlockOverlayManager } from './components/BlockOverlayHost';
import { PermissionChecker } from './services/PermissionChecker';
import { VideoTracker } from './services/VideoTracker';

const DEFAULT_CONTENT_CONFIG: NonNullable<ProtocolMap['check-permission']['res']['config']> = {
  debtEnabled: true,
  entertainmentRatio: 2.0,
  learningRepayRatio: -1.0,
  maxDebtMinutes: 60,
  bankruptcyLockHours: 24,
  postWatchCooldownMinutes: 5,
  collectionDetectionEnabled: true,
};

interface SafeSendMessageFn {
  <T>(type: keyof ProtocolMap, data?: unknown): Promise<T | null>;
}

export class PermissionOrchestrator {
  private checkInProgress = false;
  private pendingCheck = false;

  constructor(
    private metadataExtractor: VideoMetadataExtractor,
    private blockOverlayManager: BlockOverlayManager,
    private permissionChecker: PermissionChecker,
    private videoTracker: VideoTracker,
    private safeSendMessage: SafeSendMessageFn,
  ) {}

  async checkPermission(): Promise<void> {
    if (this.checkInProgress) {
      this.pendingCheck = true;
      return;
    }

    this.checkInProgress = true;
    try {
      await this.runCheckPermission();
    } finally {
      this.checkInProgress = false;
      if (this.pendingCheck) {
        this.pendingCheck = false;
        setTimeout(() => this.checkPermission(), 100);
      }
    }
  }

  /**
   * 解除拦截判决前的预遮挡,并恢复被自动暂停的视频(仅恢复我们暂停的那些,
   * 用户手动暂停的不动)。
   */
  private clearPendingBlock(): void {
    document.documentElement.classList.remove('bfm-pending');
    document.querySelectorAll('video[data-bfm-autopaused]').forEach((el) => {
      const video = el as HTMLVideoElement;
      video.removeAttribute('data-bfm-autopaused');
      void video.play().catch(() => {});
    });
  }

  private async runCheckPermission(): Promise<void> {
    logger.debug('Content', 'Checking permission...');

    const configForExtraction = this.permissionChecker.getLatestConfig() || DEFAULT_CONTENT_CONFIG;

    let metadata = this.metadataExtractor.extractVideoMetadata(configForExtraction.collectionDetectionEnabled);

    if (this.metadataExtractor.isBangumiPage()) {
      logger.debug('Content', 'Extracting bangumi season metadata with retry...');
      const seasonMetadata = await this.metadataExtractor.extractBangumiMetadataWithRetry(
        configForExtraction.collectionDetectionEnabled,
        10,
        MS_PER_SECOND,
      );
      if (seasonMetadata) metadata = seasonMetadata;
    } else if (metadata) {
      // 普通视频合集检测:ugc_season 命中 → 合集级身份(整合集一个永久项)。
      // 解析限时 1.5s,API 卡死不得拖住拦截判决。
      const resolution = this.metadataExtractor.resolveVideoCollectionMetadataWithRetry(
        metadata.bvid,
        configForExtraction.collectionDetectionEnabled,
      );
      const capped = Promise.race([
        resolution,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500)),
      ]);
      const collectionMetadata = await capped;
      if (collectionMetadata) metadata = collectionMetadata;
    }

    if (!metadata && this.metadataExtractor.isLivePage()) {
      logger.debug('Content', 'Extracting live metadata with retry...');
      metadata = await this.metadataExtractor.extractLiveMetadataWithRetry(10, MS_PER_SECOND);
    }

    if (!metadata) {
      logger.debug('Content', 'No metadata found, removing block');
      this.clearPendingBlock();
      this.videoTracker.stopTracking();
      this.blockOverlayManager.remove();
      return;
    }

    const result = await this.permissionChecker.checkPermission(metadata, DEFAULT_CONTENT_CONFIG);

    if (!result) {
      logger.debug('Content', 'Failed to get permission result, allowing video');
      this.clearPendingBlock();
      this.blockOverlayManager.remove();
      return;
    }

    this.videoTracker.updateBvid(metadata.bvid);
    this.videoTracker.updateConfig(result.config || null);
    this.videoTracker.updateVideoTag(result.videoTag || 'ENTERTAINMENT');
    this.videoTracker.updateVideoMetadata(metadata.title, metadata.uploader);
    this.videoTracker.setupVideoTracking();

    if (result.uploaderAllowed) {
      logger.debug('Content', 'Uploader is in allowlist, allowing video');
      this.clearPendingBlock();
      this.blockOverlayManager.remove();
      return;
    }

    if (!result.allowed) {
      logger.debug('Content', 'Permission denied, showing block overlay');
      const isBankruptcy = result.reason === 'BANKRUPTCY';

      const { behaviorLog, config } = await StorageRepository.getKeys('behaviorLog', 'config');
      const dailyBypassEnabled = (config.dailyBypassEnabled as boolean) ?? true;
      const dailyBypassQuota = (config.dailyBypassQuota as number) ?? 3;
      
      // Reset daily counter if needed (cross-day scenario)
      const today = getTodayKey();
      const needsReset = resetQuotaIfNeeded(behaviorLog.lastQuotaResetDate, today);
      const dailyBypassesUsedToday = needsReset ? 0 : (behaviorLog.dailyBypassesUsedToday || 0);
      const remainingUses = Math.max(0, dailyBypassQuota - dailyBypassesUsedToday);

      const bypassInfo = {
        enabled: !isBankruptcy && dailyBypassEnabled,
        remainingUses,
      };

      const handleDailyBypass = async () => {
        try {
          const response = await this.safeSendMessage<ProtocolMap['daily-bypass']['res']>('daily-bypass', {});
          if (response?.success) {
            this.blockOverlayManager.remove();
            setTimeout(() => this.checkPermission(), 100);
          } else {
            alert(response?.message || '操作失败，请重试');
          }
        } catch {
          alert('操作失败，请重试');
        }
      };

      this.blockOverlayManager.show(
        metadata,
        result.reason,
        bypassInfo,
        (m: VideoMetadata) => this.addToPermanent(m),
        () => this.blockOverlayManager.openManagerPage(),
        handleDailyBypass
      );
      // 保持 pending:内容隐藏 + 持续暂停,禁止 B 站在遮罩背后自动播放。
      // 每日豁免后 checkPermission 会重新走放行分支并解除。
    } else {
      logger.debug('Content', 'Permission granted, removing block');
      this.clearPendingBlock();
      this.blockOverlayManager.remove();
    }
  }

  private async addToPermanent(metadata: VideoMetadata): Promise<void> {
    if (!chrome.runtime?.id) {
      console.error('[Content] Extension context invalidated');
      alert('扩展已失效，请刷新页面或重新加载扩展');
      return;
    }

    const tagSelection = await this.blockOverlayManager.showTagSelectionDialog(metadata);
    if (!tagSelection) return;

    try {
      const payload = {
        metadata: {
          bvid: metadata.bvid,
          title: metadata.title,
          uploader: metadata.uploader,
          coverUrl: metadata.coverUrl,
          tag: tagSelection,
          addedAt: metadata.addedAt,
        },
      } satisfies ProtocolMap['add-to-permanent']['req'];

      const result = await this.safeSendMessage<ProtocolMap['add-to-permanent']['res']>('add-to-permanent', payload);

      if (result === null) {
        logger.error('Content', 'Failed to send message: result is null');
        alert('消息发送失败，请刷新页面后重试');
        return;
      }

      if (result.success) {
        const tagText = tagSelection === 'LEARNING' ? '学习' : tagSelection === 'MUSIC' ? '音乐' : '娱乐';
        alert(`${result.message || '已加入永久放行'}！标签：${tagText}`);
        this.checkPermission();
      } else {
        alert(result.message || '添加永久放行失败，请重试');
      }
    } catch (error) {
      console.error('[Content] Failed to add permanent video:', error);
      alert('添加永久放行失败，请重试');
    }
  }
}
