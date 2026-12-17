import { describe, it, expect, beforeEach } from 'vitest';
import {
  VideoMetadataExtractor,
  bangumiMetadataFromSeason,
} from '@content/services/VideoMetadataExtractor';

function setLocation(pathname: string, title = ''): void {
  Object.defineProperty(window, 'location', {
    value: { pathname },
    writable: true,
  });
  document.title = title;
}

describe('VideoMetadataExtractor.extractVideoMetadata', () => {
  let extractor: VideoMetadataExtractor;

  beforeEach(() => {
    extractor = new VideoMetadataExtractor();
    document.body.innerHTML = '';
    document.title = '';
  });

  it('should extract bangumi episode with synthetic EP id', () => {
    setLocation('/bangumi/play/ep96644');
    document.body.innerHTML = '<h1 class="media-info-title">测试番剧 第1话</h1>';

    const metadata = extractor.extractVideoMetadata(false);
    expect(metadata).not.toBeNull();
    expect(metadata!.bvid).toBe('EP_96644');
    expect(metadata!.title).toBe('测试番剧 第1话');
    expect(metadata!.tag).toBe('ENTERTAINMENT');
  });

  it('should fall back to document title and fixed uploader on bangumi pages', () => {
    setLocation('/bangumi/play/ss12345', '某番剧 全12话 - 哔哩哔哩');

    const metadata = extractor.extractVideoMetadata(false);
    expect(metadata).not.toBeNull();
    expect(metadata!.bvid).toBe('SS_12345');
    expect(metadata!.title).toBe('某番剧 全12话');
    expect(metadata!.uploader).toBe('番剧');
  });

  it('should still extract regular videos by BV id', () => {
    setLocation('/video/BV1xx411c7mD');
    document.body.innerHTML = `
      <h1 class="video-title">普通视频</h1>
      <span class="up-name">某UP主</span>
    `;

    const metadata = extractor.extractVideoMetadata(false);
    expect(metadata).not.toBeNull();
    expect(metadata!.bvid).toBe('BV1xx411c7mD');
    expect(metadata!.title).toBe('普通视频');
    expect(metadata!.uploader).toBe('某UP主');
  });

  it('should return null for unrelated pages', () => {
    setLocation('/');
    expect(extractor.extractVideoMetadata(false)).toBeNull();
  });
});

describe('bangumi collection detection', () => {
  let extractor: VideoMetadataExtractor;

  beforeEach(() => {
    extractor = new VideoMetadataExtractor();
    document.body.innerHTML = '';
    document.title = '';
  });

  it('should flag bangumi play pages', () => {
    setLocation('/bangumi/play/ep96644');
    expect(extractor.isBangumiPage()).toBe(true);
    setLocation('/bangumi/play/ss5523');
    expect(extractor.isBangumiPage()).toBe(true);
    setLocation('/video/BV1xx411c7mD');
    expect(extractor.isBangumiPage()).toBe(false);
  });

  const season = {
    season_id: 5523,
    title: '3月的狮子',
    cover: 'http://i0.hdslb.com/bfs/bangumi/cover.jpg',
    episodes: [
      { id: 96644, title: '第1话 有一手', cover: 'http://i0.hdslb.com/bfs/bangumi/ep1.jpg' },
      { id: 96645, title: '第2话', cover: 'http://i0.hdslb.com/bfs/bangumi/ep2.jpg' },
    ],
  };

  it('should use the season identity when collection detection is on', () => {
    const metadata = bangumiMetadataFromSeason(season, '96644', true);
    expect(metadata).not.toBeNull();
    expect(metadata!.bvid).toBe('SS_5523');
    expect(metadata!.title).toBe('3月的狮子');
    expect(metadata!.coverUrl).toBe(season.cover);
    expect(metadata!.uploader).toBe('番剧');
  });

  it('should use the episode identity when collection detection is off', () => {
    const metadata = bangumiMetadataFromSeason(season, '96644', false);
    expect(metadata!.bvid).toBe('EP_96644');
    expect(metadata!.title).toBe('第1话 有一手');
    expect(metadata!.coverUrl).toBe('http://i0.hdslb.com/bfs/bangumi/ep1.jpg');
  });

  it('should fall back to the season identity without an episode id', () => {
    const metadata = bangumiMetadataFromSeason(season, null, false);
    expect(metadata!.bvid).toBe('SS_5523');
  });

  it('should return null without a season id', () => {
    expect(bangumiMetadataFromSeason({}, '96644', true)).toBeNull();
  });

  it('should clean the bangumi document title fallback', () => {
    setLocation('/bangumi/play/ep96644', '3月的狮子第1集-番剧-全集-高清正版在线观看-bilibili-哔哩哔哩');
    const metadata = extractor.extractVideoMetadata(false);
    expect(metadata).not.toBeNull();
    expect(metadata!.bvid).toBe('EP_96644');
    expect(metadata!.title).toBe('3月的狮子第1集');
  });
});
