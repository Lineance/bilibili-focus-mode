import { BILIBILI_CDN_LIVE_COVER, TITLE_MAX_LENGTH } from '@core/constants';
import type { VideoMetadata } from '@core/types';
import { logger } from '@core/utils/logger';

export interface BangumiSeasonInfo {
  season_id?: number;
  title?: string;
  cover?: string;
  episodes?: Array<{ id?: number; title?: string; cover?: string }>;
}

/** 季级身份:番剧一律 SS_<season_id>(加入永久 = 整季放行,无感化);
 *  单集 epId 不参与身份,季页本身可播。 */
export function bangumiMetadataFromSeason(
  season: BangumiSeasonInfo,
): VideoMetadata | null {
  if (!season.season_id) return null;
  const bvid = `SS_${season.season_id}`;
  let title = season.title || '';
  if (!title) {
    // 番剧页 document.title 兼容两种尾巴:"<标题> - 哔哩哔哩" 与 "-番剧-全集-高清正版在线观看-bilibili"
    title = document.title
      .replace(/-番剧.*$/, '')
      .replace(/\s*-\s*(?:哔哩哔哩|bilibili).*$/i, '')
      .trim();
  }
  if (!title) title = 'Unknown';
  return {
    bvid,
    title: title.slice(0, TITLE_MAX_LENGTH),
    uploader: '番剧',
    coverUrl: season.cover || '',
    tag: 'ENTERTAINMENT',
    addedAt: Date.now(),
  };
}

export interface UgcSeasonInfo {
  id?: number;
  title?: string;
  mid?: number;
  cover?: string;
  sections?: Array<{ episodes?: Array<{ bvid?: string; title?: string }> }>;
}

export interface UgcCollectionData {
  seasonId: number;
  mid: number;
  title: string;
  cover: string;
  episodes: Array<{ bvid: string; title: string }>;
}

/** ugc_season 命中 → 合集级身份 SID_<sid>_<mid>,标题/封面取合集元数据。 */
export function ugcCollectionDataFromApi(
  data: { pic?: string; ugc_season?: UgcSeasonInfo },
): UgcCollectionData | null {
  const season = data.ugc_season;
  if (!season?.id || !season.mid) return null;
  return {
    seasonId: season.id,
    mid: season.mid,
    title: (season.title || 'Unknown').slice(0, TITLE_MAX_LENGTH),
    cover: season.cover || data.pic || '',
    episodes: (season.sections ?? [])
      .flatMap((section) => section.episodes ?? [])
      .filter((episode) => !!episode.bvid)
      .map((episode) => ({ bvid: episode.bvid!, title: episode.title || '' })),
  };
}

/** ugc_season 命中 → 合集级身份 SID_<sid>_<mid>,标题/封面取合集元数据;
 *  videoBvid 保留触发检测的单集 BV,供管理页跳转直达视频而非合集页。 */
export function videoCollectionMetadataFromApi(
  data: { bvid?: string; pic?: string; ugc_season?: UgcSeasonInfo },
  collectionDetectionEnabled: boolean,
): VideoMetadata | null {
  const seasonData = ugcCollectionDataFromApi(data);
  if (!collectionDetectionEnabled || !seasonData) return null;
  return {
    bvid: `SID_${seasonData.seasonId}_${seasonData.mid}`,
    videoBvid: data.bvid,
    title: seasonData.title,
    uploader: '合集',
    coverUrl: seasonData.cover,
    tag: 'ENTERTAINMENT',
    addedAt: Date.now(),
  };
}

export class VideoMetadataExtractor {
  /** 番剧播放页(ep/ss) */
  isBangumiPage(): boolean {
    return /\/bangumi\/play\/(?:ep|ss)\d+/.test(window.location.pathname);
  }

  private collectionCache = new Map<string, VideoMetadata | null>();
  private collectionSeasonCache = new Map<string, UgcCollectionData | null>();
  private bangumiSeasonCache = new Map<string, VideoMetadata | null>();

  getBvid(): string | null {
    return window.location.pathname.match(/\/video\/(BV\w{1,50})/)?.[1] ?? null;
  }

  /** 合集数据(含分集列表);缓存自 resolve 的 view API 结果,未解析过则现解析。 */
  async ensureCollectionSeason(
    bvid: string,
    collectionDetectionEnabled: boolean,
  ): Promise<UgcCollectionData | null> {
    await this.resolveVideoCollectionMetadataWithRetry(bvid, collectionDetectionEnabled);
    return this.collectionSeasonCache.get(bvid) ?? null;
  }

  /**
   * 普通视频合集检测:view API 的 ugc_season 命中时,身份为
   * SID_<season_id>_<mid> —— 加入永久组一次,整个合集自动放行。
   * 无合集/关闭合集检测时返回 null(保持 BV 单视频身份)。
   */
  async resolveVideoCollectionMetadataWithRetry(
    bvid: string,
    collectionDetectionEnabled: boolean,
    maxRetries = 2,
    delay = 500,
  ): Promise<VideoMetadata | null> {
    if (!collectionDetectionEnabled || !bvid.startsWith('BV')) return null;
    if (this.collectionCache.has(bvid)) {
      return this.collectionCache.get(bvid) ?? null;
    }

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (attempt > 0) {
        // tsconfig lib 低于 es2024,Promise.withResolvers 不可用
        await new Promise<void>((resolve) => setTimeout(resolve, delay));
      }
      try {
        const response = await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`, {
          credentials: 'omit',
        });
        const body = (await response.json()) as {
          code?: number;
          data?: { bvid?: string; pic?: string; ugc_season?: UgcSeasonInfo };
        };
        const data = body?.data;
        // code 0 即最终答案:无合集也立即缓存 null 并返回,不进重试
        if (body?.code === 0) {
          const seasonData = ugcCollectionDataFromApi(data ?? {});
          if (seasonData) this.collectionSeasonCache.set(bvid, seasonData);
          else this.collectionSeasonCache.set(bvid, null);
          const metadata = videoCollectionMetadataFromApi(data ?? {}, collectionDetectionEnabled);
          this.collectionCache.set(bvid, metadata);
          if (metadata) return metadata;
          return null;
        }
        logger.debug('Content', 'Video view api returned no result:', body?.code);
      } catch (error) {
        logger.debug('Content', 'Video view api failed:', error);
      }
    }
    return null;
  }

  /**
   * Extract video metadata from page. Bangumi play pages get a synthetic id
   * (EP_/SS_, same convention as LIVE_) so permission checks and debt tracking
   * cover anime episodes exactly like regular videos.
   */
  extractVideoMetadata(collectionDetectionEnabled: boolean): VideoMetadata | null {
    const bvidMatch = window.location.pathname.match(/\/video\/(BV\w{1,50})/);
    const bangumiMatch = window.location.pathname.match(/\/bangumi\/play\/(ep|ss)(\d+)/);

    let bvid: string;
    let titleSelector: string;
    if (bangumiMatch) {
      bvid = `${bangumiMatch[1].toUpperCase()}_${bangumiMatch[2]}`;
      titleSelector = 'h1.media-info-title, .media-info-title, .bangumi-title';
    } else if (bvidMatch) {
      bvid = bvidMatch[1];
      titleSelector = 'h1.video-title, .video-title, h1.title';
    } else {
      return null;
    }

    const titleEl = document.querySelector(titleSelector);
    const uploaderEl = document.querySelector('.up-name, .username, .up-info__name, a.up-name');

    let titleText = titleEl?.textContent?.trim().slice(0, TITLE_MAX_LENGTH) || '';
    if (!titleText) {
      // 番剧页兜底:document.title 形如 "<标题>第1集-番剧-全集-高清正版在线观看-bilibili-哔哩哔哩"
      titleText = document.title
        .replace(/-番剧.*$/, '')
        .replace(/\s*-\s*(?:哔哩哔哩|bilibili).*$/i, '')
        .trim()
        .slice(0, TITLE_MAX_LENGTH);
    }
    if (!titleText) titleText = 'Unknown';

    if (collectionDetectionEnabled) {
      const collectionTitleEl = document.querySelector('.video-collection-title, .collection-title, .multi-page-title');
      if (collectionTitleEl?.textContent) {
        titleText = collectionTitleEl.textContent.trim().slice(0, TITLE_MAX_LENGTH);
      }
    }

    const coverUrl = this.extractCoverUrl();

    return {
      bvid,
      title: titleText,
      // 番剧没有 UP 主;固定名称让"允许 UP 主"可以批量放行全部番剧
      uploader: uploaderEl?.textContent?.trim() || '番剧',
      coverUrl,
      tag: 'ENTERTAINMENT',
      addedAt: Date.now(),
    };
  }

  /**
   * 番剧合集检测:把播放页解析到"季"(season)级别,身份恒为 SS_<season_id>
   * —— 加入永久组一次,整季自动放行(无感化)。API 不可达时退回 URL 身份
   * (单集),保护不缺席。
   */
  async extractBangumiMetadataWithRetry(
    maxRetries = 5,
    delay = 1000,
  ): Promise<VideoMetadata | null> {
    const pathname = window.location.pathname;
    const epMatch = pathname.match(/\/bangumi\/play\/ep(\d+)/);
    const ssMatch = pathname.match(/\/bangumi\/play\/ss(\d+)/);
    if (!epMatch && !ssMatch) return null;

    const cacheKey = `${epMatch?.[1] ?? ''}|${ssMatch?.[1] ?? ''}`;
    if (this.bangumiSeasonCache.has(cacheKey)) {
      return this.bangumiSeasonCache.get(cacheKey) ?? null;
    }

    // 总时限 5s:API 挂起时预遮挡不能无限期拖着页面
    const deadline = Date.now() + 5000;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (attempt > 0) {
        if (Date.now() >= deadline) break;
        // tsconfig lib 低于 es2024,Promise.withResolvers 不可用
        await new Promise<void>((resolve) => setTimeout(resolve, delay));
      }
      try {
        const query = epMatch ? `ep_id=${epMatch[1]}` : `season_id=${ssMatch![1]}`;
        const response = await fetch(`https://api.bilibili.com/pgc/view/web/season?${query}`, {
          credentials: 'omit',
        });
        const body = (await response.json()) as { code?: number; result?: BangumiSeasonInfo };
        const result = body?.result;
        if (body?.code === 0 && result?.season_id) {
          const metadata = bangumiMetadataFromSeason(result);
          this.bangumiSeasonCache.set(cacheKey, metadata);
          return metadata;
        }
        logger.debug('Content', 'Bangumi season api returned no result:', body?.code);
      } catch (error) {
        logger.debug('Content', 'Bangumi season api failed:', error);
      }
    }

    logger.warn('Content', 'Bangumi season api unreachable; falling back to episode identity');
    const fallback = this.extractVideoMetadata(false);
    this.bangumiSeasonCache.set(cacheKey, fallback);
    return fallback;
  }

  /**
   * Extract live metadata from page with retry mechanism
   */
  async extractLiveMetadataWithRetry(maxRetries = 5, delay = 1000): Promise<VideoMetadata | null> {
    const roomIdMatch = window.location.pathname.match(/(?:\/live\/)?(\d{1,20})/);
    if (!roomIdMatch) {
      logger.warn('Content', 'No room ID found in pathname');
      return null;
    }

    const roomId = roomIdMatch[1];
    
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      const titleEl = this.findLiveTitleElement();
      const uploaderEl = this.findLiveUploaderElement();

      if (titleEl?.textContent?.trim() && uploaderEl?.textContent?.trim()) {
        const titleText = titleEl.textContent.trim().slice(0, TITLE_MAX_LENGTH);
        const uploaderName = uploaderEl.textContent.trim();

        const coverUrl = this.extractLiveCoverUrl(roomId);

        return {
          bvid: `LIVE_${roomId}`,
          title: titleText,
          uploader: uploaderName,
          coverUrl,
          tag: 'ENTERTAINMENT',
          addedAt: Date.now(),
        };
      }

      if (attempt < maxRetries) {
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }

    return null;
  }

  /**
   * Check if current page is a live streaming page
   */
  isLivePage(): boolean {
    if (typeof window === 'undefined' || !window.location) {
      return false;
    }
    return window.location.pathname.startsWith('/live/') ||
           window.location.host === 'live.bilibili.com' ||
           /^\/\d+$/.test(window.location.pathname);
  }

  /**
   * Check if current page is search page
   */
  isSearchPage(): boolean {
    if (typeof window === 'undefined' || !window.location) {
      return false;
    }
    return window.location.pathname.startsWith('/search') ||
           window.location.host === 'search.bilibili.com';
  }

  /**
   * Find live title element with combined selector
   */
  private findLiveTitleElement(): Element | null {
    const combinedSelector = [
      '#head-info-vm > div > div.lower-row > div.left-ctnr > div.live-title > div > div',
      '#head-info-vm .title-length-limit',
      '#head-info-vm .live-title',
      '[data-v-65e2b007]',
      '.live-title .text',
      '.title-length-limit',
      '.room-title',
      'h1.title',
      '[class*="title"]',
      'h1',
    ].join(', ');

    try {
      const el = document.querySelector(combinedSelector);
      if (el && el.textContent?.trim()) {
        return el;
      }
    } catch (e) {
      logger.warn('Content', 'Error with combined selector:', e);
    }
    return null;
  }

  /**
   * Find live uploader element with multiple selectors
   */
  private findLiveUploaderElement(): Element | null {
    const uploaderSelectors = [
      '#head-info-vm > div > div.upper-row > div.left-ctnr.left-header-area > a',
      '#head-info-vm .room-owner-username',
      '[data-v-4dfcc850]',
      '.room-owner-username',
      '.anchor-name',
      '.up-name',
      '.username',
      'a[href*="space"]'
    ];
    
    for (const selector of uploaderSelectors) {
      try {
        const el = document.querySelector(selector);
        if (el && el.textContent?.trim()) {
          return el;
        }
      } catch (e) {
        logger.warn('Content', 'Error with selector:', selector, e);
      }
    }
    return null;
  }

  /**
   * Extract cover URL from page
   */
  private extractCoverUrl(): string {
    const coverSelectors = [
      'img[src*="hdslb.com"]',
      'img[src*="bilibili.com"]',
      '.video-cover img',
      '.bilibili-player-video-cover img',
      '.bpx-player-video-cover img',
      '.cover img',
      'meta[property="og:image"]',
    ];

    for (const selector of coverSelectors) {
      const el = document.querySelector(selector);
      if (el) {
        if (selector.includes('meta')) {
          const coverUrl = (el as HTMLMetaElement).content || '';
          if (coverUrl) return coverUrl;
        } else {
          const coverUrl = (el as HTMLImageElement).src || '';
          if (coverUrl) return coverUrl;
        }
      }
    }

    return '';
  }

  /**
   * Extract live cover URL
   */
  private extractLiveCoverUrl(roomId: string): string {
    const coverSelectors = [
      '.room-cover img',
      '.live-cover img',
      '[class*="cover"] img',
      'meta[property="og:image"]',
    ];

    for (const selector of coverSelectors) {
      const el = document.querySelector(selector);
      if (el) {
        if (selector.includes('meta')) {
          const coverUrl = (el as HTMLMetaElement).content || '';
          if (coverUrl) return coverUrl;
        } else {
          const coverUrl = (el as HTMLImageElement).src || '';
          if (coverUrl) return coverUrl;
        }
      }
    }

    return `${BILIBILI_CDN_LIVE_COVER}/${roomId}.jpg`;
  }
}
