import type { UgcCollectionData } from './VideoMetadataExtractor';
import { logger } from '@core/utils/logger';

/**
 * 合集侧栏自渲染:原生合集面板用 JS 自管滚动高度,CSS 无法让分集列表随
 * 播放器高度延展,因此解析 ugc_season 分集后自行渲染。分集点击跳转对应
 * 视频;当前集高亮;列表内部滚动,填满面板高度。
 */
export class CollectionPanelRenderer {
  private container: HTMLDivElement | null = null;
  private renderedKey: string | null = null;

  render(season: UgcCollectionData, currentBvid: string): void {
    const key = `${season.seasonId}:${currentBvid}`;
    if (!this.container) {
      const column = document.querySelector('.right-container-inner');
      if (!column) {
        logger.debug('CollectionPanelRenderer', 'right column not ready; retry on next navigation');
        return;
      }
      this.container = document.createElement('div');
      this.container.className = 'bfm-coll-panel';
      // 插到弹幕列表之前(UP 卡之后),flex order 由静态 CSS 控制
      const danmaku = column.querySelector('.video-pod-above-modules');
      column.insertBefore(this.container, danmaku);
    }
    if (this.renderedKey === key) return;
    this.renderedKey = key;

    const index = season.episodes.findIndex((episode) => episode.bvid === currentBvid);
    const items = season.episodes
      .map((episode, i) => `
        <a class="bfm-coll-item${episode.bvid === currentBvid ? ' bfm-coll-item--active' : ''}"
           href="/video/${episode.bvid}">
          <span class="bfm-coll-item__num">${i + 1}</span>
          <span class="bfm-coll-item__title">${escapeHtml(episode.title)}</span>
        </a>`)
      .join('');
    const progress =
      index >= 0 ? `${index + 1}/${season.episodes.length}` : `共 ${season.episodes.length} 集`;
    this.container.innerHTML = `
      <div class="bfm-coll-head">
        <div class="bfm-coll-title">
          <span>${escapeHtml(season.title)}</span>
          <span class="bfm-coll-progress">${progress}</span>
        </div>
      </div>
      <div class="bfm-coll-list">${items}</div>`;
  }

  remove(): void {
    this.renderedKey = null;
    this.container?.remove();
    this.container = null;
  }
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      default: return '&#39;';
    }
  });
}
