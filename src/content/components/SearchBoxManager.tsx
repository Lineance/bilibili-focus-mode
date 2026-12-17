/* eslint-disable react-refresh/only-export-components */

import { StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { BILIBILI_SEARCH_URL } from '@core/constants';
import { SearchBox } from './SearchBox';

// 搜索页结构性净化(隐藏头部导航、热搜面板等)已随 purify.css 在
// document_start 静态注入;这里不再重复注入样式。

function SearchBoxShell({ keyword, centered }: { keyword: string; centered: boolean }) {
  return (
    <StrictMode>
      <SearchBox keyword={keyword} centered={centered} />
    </StrictMode>
  );
}

export class SearchBoxManager {
  private container: HTMLDivElement | null = null;
  private root: Root | null = null;
  private currentUrl: string | null = null;

  isSearchPage(): boolean {
    return window.location.href.startsWith(BILIBILI_SEARCH_URL);
  }

  check(): void {
    if (!this.isSearchPage()) {
      this.remove();
      return;
    }

    const url = window.location.href;
    if (url === this.currentUrl) return;
    this.currentUrl = url;

    const params = new URLSearchParams(window.location.search);
    const keyword = params.get('keyword') || '';
    const isEntryPage = !keyword;

    this.mount(keyword, isEntryPage);
  }

  private mount(keyword: string, centered: boolean): void {
    this.unmountContent();

    // 仅结果页的固定顶栏需要内容避让；入口页搜索框随文档流居中，无需补偿。
    document.body.classList.toggle('bfm-search-padded', !centered);

    this.container = document.createElement('div');
    this.container.id = 'bilibili-focus-mode-searchbox-host';
    document.body.appendChild(this.container);

    this.root = createRoot(this.container);
    this.root.render(
      <SearchBoxShell keyword={keyword} centered={centered} />
    );
  }

  private unmountContent(): void {
    document.body.classList.remove('bfm-search-padded');
    if (this.root) {
      this.root.unmount();
      this.root = null;
    }
    if (this.container) {
      this.container.remove();
      this.container = null;
    }
  }

  remove(): void {
    this.unmountContent();
    this.currentUrl = null;
  }
}
