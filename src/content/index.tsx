import { logger } from '@core/utils/logger';
import type { ExtensionConfig } from '@core/types';
import type { ProtocolMap } from '@core/protocol';
import { StorageRepository } from '@core/storage/StorageRepository';
import { StyleSimplificationService } from '@core/services';
import { sendMessage } from 'webext-bridge/content-script';
import { VideoMetadataExtractor } from './services/VideoMetadataExtractor';
import { BlockOverlayManager } from './components/BlockOverlayHost';
import { SearchBoxManager } from './components/SearchBoxManager';
import { VideoTracker } from './services/VideoTracker';
import { PermissionChecker } from './services/PermissionChecker';
import { SearchPageHandler } from './services/SearchPageHandler';
import { StyleInjector } from './services/StyleInjector';
import { NavigationWatcher } from './NavigationWatcher';
import { PermissionOrchestrator } from './PermissionOrchestrator';
import { StyleOrchestrator } from './StyleOrchestrator';
import { MigratedComponentOrchestrator } from './MigratedComponentOrchestrator';
// purify.css 由 manifest content_scripts.css 注入(document_start),不走 JS 导入

if (typeof chrome === 'undefined' || !chrome.runtime?.id) {
  // Extension context not available, skip initialization
} else {
  logger.debug('Content', 'Script loaded');

  async function safeSendMessage<T>(type: keyof ProtocolMap, data?: unknown): Promise<T | null> {
    try {
      return await sendMessage(type as never, data as never) as T;
    } catch (error) {
      if (error instanceof Error && error.message?.includes('back/forward cache')) {
        logger.debug('Content', 'Ignoring bfcache error for:', type);
        return null;
      }
      if (error instanceof Error && error.message?.includes('Extension context invalidated')) {
        logger.debug('Content', 'Extension context invalidated, reloading page...');
        window.location.reload();
        return null;
      }
      throw error;
    }
  }

  const metadataExtractor = new VideoMetadataExtractor();
  const blockOverlayManager = new BlockOverlayManager();
  const styleService = new StyleSimplificationService();
  const styleInjector = new StyleInjector();
  const permissionChecker = new PermissionChecker(safeSendMessage);
  const videoTracker = new VideoTracker(safeSendMessage);

  const permissionOrchestrator = new PermissionOrchestrator(
    metadataExtractor, blockOverlayManager, permissionChecker, videoTracker, safeSendMessage
  );
  const migratedOrchestrator = new MigratedComponentOrchestrator(styleInjector);
  const styleOrchestrator = new StyleOrchestrator(styleService, styleInjector, permissionChecker, metadataExtractor, migratedOrchestrator);
  const searchBoxManager = new SearchBoxManager();

  /**
   * 页面作用域标记,配合 manifest 静态 CSS(purify.css)在首帧前生效;
   * SPA 路由变化时在 onNavigate 里刷新。
   */
  function applyPageClasses(): void {
    const root = document.documentElement;
    const pathname = window.location.pathname;
    const isVideoPage = pathname.startsWith('/video/') || pathname.startsWith('/bangumi/play/');
    root.classList.toggle('bfm-video-page', isVideoPage);
    // 视频页每次导航都先进入待判决状态,由 PermissionOrchestrator 在判决后解除
    root.classList.toggle('bfm-pending', isVideoPage);
    const isSearch = window.location.host === 'search.bilibili.com';
    root.classList.toggle('bfm-search-page', isSearch);
    if (isSearch) {
      const hasKeyword = new URLSearchParams(window.location.search).has('keyword');
      root.classList.toggle('bfm-search-entry', !hasKeyword);
      root.classList.toggle('bfm-search-results', hasKeyword);
    } else {
      root.classList.remove('bfm-search-entry', 'bfm-search-results');
    }
    root.classList.toggle(
      'bfm-homepage',
      window.location.host === 'www.bilibili.com' &&
        (pathname === '/' || pathname === '/index.html'),
    );
  }

  // document_start 阶段立即打标记:静态 CSS 的作用域必须在首帧前就位
  applyPageClasses();

  // 拦截判决前的预遮挡:pending 期间持续暂停视频,防止"闪一下+已经开播"
  setInterval(() => {
    if (!document.documentElement.classList.contains('bfm-pending')) return;
    const video = document.querySelector('video');
    if (video && !video.paused) {
      video.dataset.bfmAutopaused = '1';
      video.pause();
    }
  }, 400);

  function onNavigate() {
    applyPageClasses();
    styleOrchestrator.checkHomepageRedirect();
    styleOrchestrator.applyStyleSimplification();
    permissionOrchestrator.checkPermission();
    searchBoxManager.check();
  }

  const searchPageHandler = new SearchPageHandler();

  if (searchPageHandler.isSearchPage()) {
    StorageRepository.getKeys('config').then(({ config }) => {
      if (config?.searchSimplification?.enabled) {
        searchPageHandler.applyFilter(config.searchSimplification);
      }
    });
  }

  chrome.storage.onChanged.addListener((changes) => {
    if (changes.config && searchPageHandler.isSearchPage()) {
      const newConfig = changes.config.newValue as ExtensionConfig;
      if (newConfig?.searchSimplification?.enabled) {
        searchPageHandler.applyFilter(newConfig.searchSimplification);
      } else {
        searchPageHandler.stopFilter();
      }
    }
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.config) {
      permissionChecker.invalidateConfig();
    }
    if (area === 'local' && (changes.config || changes.permanentGroups || changes.allowedUploaders)) {
      if (permissionChecker.getCurrentBvid()) {
        permissionOrchestrator.checkPermission();
      }
    }
  });

  if (typeof window !== 'undefined' && window.location) {
    const navWatcher = new NavigationWatcher(onNavigate);
    navWatcher.start();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', onNavigate);
  } else {
    onNavigate();
  }

  // Fallback: re-check every 5 minutes in case navigation was missed
  const FALLBACK_CHECK_MS = 5 * 60 * 1000;
  setInterval(() => {
    if (permissionChecker.getCurrentBvid()) {
      permissionOrchestrator.checkPermission();
    }
  }, FALLBACK_CHECK_MS);
}
