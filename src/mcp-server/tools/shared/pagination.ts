/**
 * @fileoverview Interpret BrAPI pagination without rewriting raw response metadata.
 * @module mcp-server/tools/shared/pagination
 */

import type { BrapiPagination } from '@/services/brapi-client/types.js';

/** SGN uses negative totals for unknown counts. A reported zero is meaningful. */
export function paginationBound(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Retain bounds across omissions in one fixed-request-size walk. A server may
 * grow its totals, but a decrease cannot certify the earlier, larger set.
 * A short terminal size still requires the caller to verify row identities.
 */
export class PageWalk {
  private count = 0;
  private stride: number | undefined;
  private total: number | undefined;
  private pages: number | undefined;

  constructor(total?: number, pages?: number, stride?: number) {
    this.total = total;
    this.pages = pages;
    this.stride = stride;
  }

  advance(page: number, length: number, requested: number, pagination?: Partial<BrapiPagination>) {
    if (pagination?.currentPage !== undefined && pagination.currentPage !== page)
      return 'wrong_page';
    const total = paginationBound(pagination?.totalCount);
    const pages = paginationBound(pagination?.totalPages);
    const size = paginationBound(pagination?.pageSize);
    // The community server reports zero on empty past-end pages only.
    if (length > 0 && pagination?.pageSize !== undefined && !size) return 'page_size_changed';
    const shrank =
      (total !== undefined && this.total !== undefined && total < this.total) ||
      (pages !== undefined && this.pages !== undefined && pages < this.pages);
    this.total = total ?? this.total;
    this.pages = pages ?? this.pages;
    const after = this.count + length;
    const end =
      (this.total !== undefined || this.pages !== undefined) &&
      (this.total === undefined || after === this.total) &&
      (this.pages === undefined || page + 1 === this.pages || (this.pages === 0 && after === 0));

    const stride = this.stride ?? requested;
    if (page > 0 && size && size !== stride) {
      if (size < stride && size === length && !shrank && end && this.count === page * stride)
        return 'short_terminal';
      if (this.stride !== undefined || this.count !== page * size) return 'page_size_changed';
    }
    if (shrank) return 'decreased_bounds';
    if (size) this.stride = size;
    this.count = after;
    if (end) return 'last';
    if (this.total === undefined && this.pages === undefined)
      return length < Math.min(requested, this.stride ?? requested) ? 'last' : 'more';
    if (length === 0) return 'empty_page_before_total';
    if (
      (this.total !== undefined && after >= this.total) ||
      (this.pages !== undefined && page + 1 >= this.pages)
    )
      return 'conflicting_bounds';
    return 'more';
  }
}
