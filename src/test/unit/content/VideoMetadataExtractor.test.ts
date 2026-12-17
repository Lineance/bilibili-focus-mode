import { describe, it, expect, beforeEach } from 'vitest';
import { VideoMetadataExtractor } from '@content/services/VideoMetadataExtractor';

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
