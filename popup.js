// 1. Các domain chỉ cần giữ 1 tab duy nhất (bỏ qua mọi khác biệt về path, query, hash)
const SINGLE_TAB_HOSTS = [
  'calendar.google.com',
];

// 2. Đặt thành true nếu muốn gom chung tất cả subdomain (VD: docs.google.com + drive.google.com -> google.com)
const MERGE_ROOT_DOMAINS = false;

// Bảng màu hỗ trợ của Chrome Tab Groups
const GROUP_COLORS = ['blue', 'cyan', 'green', 'yellow', 'orange', 'pink', 'purple', 'grey'];

const expandedDomains = new Set();

const DEFAULT_FAVICON =
  'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" rx="3" fill="%23adb5bd"/></svg>';

function getDomainGroupKey(hostname, port) {
  const portSuffix = port ? `:${port}` : '';
  if (MERGE_ROOT_DOMAINS) {
    const parts = hostname.split('.');
    if (parts.length > 2) {
      return `${parts.slice(-2).join('.')}${portSuffix}`;
    }
  }
  return `${hostname}${portSuffix}`;
}

function getNormalizedInfo(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (!['http:', 'https:'].includes(url.protocol)) {
      return null;
    }

    const hostname = url.hostname;
    const port = url.port;
    const portSuffix = port ? `:${port}` : '';
    const domainGroup = getDomainGroupKey(hostname, port);

    if (SINGLE_TAB_HOSTS.includes(hostname)) {
      return {
        domainGroup,
        matchKey: `${hostname}${portSuffix} (Chỉ giữ 1 tab)`,
      };
    }

    let pathname = url.pathname;
    if (pathname.length > 1 && pathname.endsWith('/')) {
      pathname = pathname.slice(0, -1);
    }

    return {
      domainGroup,
      matchKey: `${hostname}${portSuffix}${pathname}`,
    };
  } catch (e) {
    return null;
  }
}

// Hàm cho ngủ đông danh sách tab (tự động bỏ qua tab đã ngủ đông hoặc tab đang mở hiện tại)
async function discardTabsSafely(tabsToDiscard, activeTabIdInCurrentWindow) {
  for (const tab of tabsToDiscard) {
    // Bỏ qua tab đang xem hiện tại, tab đã ngủ đông sẵn, hoặc tab đang phát âm thanh
    if (tab.id === activeTabIdInCurrentWindow || tab.discarded || tab.audible) {
      continue;
    }
    try {
      // Nếu tab đang active ở một cửa sổ khác, Chrome không cho discard trực tiếp nếu chưa bỏ active,
      // nhưng chrome.tabs.discard vẫn hoạt động với đa số tab nền; bọc try/catch để đảm bảo không lỗi hàng loạt
      await chrome.tabs.discard(tab.id);
    } catch (err) {
      console.warn('Không thể cho ngủ đông tab:', tab.url, err);
    }
  }
}

// Kéo toàn bộ tab của 1 domain từ TẤT CẢ cửa sổ về cửa sổ hiện tại và gom thành Tab Group
async function groupTabsToCurrentWindow(domainEntry, colorIndex = 0) {
  const currentWindow = await chrome.windows.getCurrent();
  const targetWindowId = currentWindow.id;

  const unpinnedTabs = [];
  domainEntry.subGroups.forEach((sg) => {
    sg.tabs.forEach((t) => {
      if (!t.pinned) unpinnedTabs.push(t);
    });
  });

  if (unpinnedTabs.length === 0) return;

  unpinnedTabs.sort((a, b) => (a.url || '').localeCompare(b.url || ''));

  const tabsFromOtherWindows = unpinnedTabs
    .filter((t) => t.windowId !== targetWindowId)
    .map((t) => t.id);

  if (tabsFromOtherWindows.length > 0) {
    await chrome.tabs.move(tabsFromOtherWindows, {
      windowId: targetWindowId,
      index: -1,
    });
  }

  const allTabIds = unpinnedTabs.map((t) => t.id);
  const groupId = await chrome.tabs.group({
    tabIds: allTabIds,
    createProperties: { windowId: targetWindowId },
  });

  const color = GROUP_COLORS[colorIndex % GROUP_COLORS.length];
  await chrome.tabGroups.update(groupId, {
    title: domainEntry.domain,
    color,
    collapsed: true,
  });
}

async function scanTabs() {
  const currentWindow = await chrome.windows.getCurrent();
  const tabs = await chrome.tabs.query({});

  // Xác định tab đang mở hiện tại (active ở cửa sổ hiện tại) để bảo vệ không cho ngủ đông
  const currentActiveTab = tabs.find(
    (t) => t.windowId === currentWindow.id && t.active
  );
  const activeTabId = currentActiveTab ? currentActiveTab.id : null;

  const domainMap = new Map();

  for (const tab of tabs) {
    const info = getNormalizedInfo(tab.url);
    if (!info) continue;

    if (!domainMap.has(info.domainGroup)) {
      domainMap.set(info.domainGroup, {
        domain: info.domainGroup,
        favicon: tab.favIconUrl || DEFAULT_FAVICON,
        subGroupsMap: new Map(),
        totalTabs: 0,
        duplicateCount: 0,
        awakeCount: 0, // Số tab đang thức (chưa ngủ đông và không phải tab đang xem)
      });
    }

    const domainEntry = domainMap.get(info.domainGroup);
    if (!domainEntry.favicon || domainEntry.favicon === DEFAULT_FAVICON) {
      if (tab.favIconUrl) domainEntry.favicon = tab.favIconUrl;
    }

    if (!domainEntry.subGroupsMap.has(info.matchKey)) {
      domainEntry.subGroupsMap.set(info.matchKey, {
        matchKey: info.matchKey,
        tabs: [],
      });
    }

    domainEntry.subGroupsMap.get(info.matchKey).tabs.push(tab);
    domainEntry.totalTabs += 1;
    if (!tab.discarded && tab.id !== activeTabId) {
      domainEntry.awakeCount += 1;
    }
  }

  const domainList = [];
  for (const domainEntry of domainMap.values()) {
    if (domainEntry.totalTabs < 2) continue;

    let dupCount = 0;
    const subGroups = Array.from(domainEntry.subGroupsMap.values());

    subGroups.forEach((sg) => {
      if (sg.tabs.length > 1) {
        dupCount += sg.tabs.length - 1;
      }
    });

    subGroups.sort((a, b) => b.tabs.length - a.tabs.length);

    domainEntry.subGroups = subGroups;
    domainEntry.duplicateCount = dupCount;
    domainList.push(domainEntry);
  }

  domainList.sort((a, b) => {
    if (b.duplicateCount !== a.duplicateCount) {
      return b.duplicateCount - a.duplicateCount;
    }
    return b.totalTabs - a.totalTabs;
  });

  render(domainList, activeTabId);
}

function render(domainList, activeTabId) {
  const listEl = document.getElementById('list');
  const summaryEl = document.getElementById('summary');
  const groupAllBtn = document.getElementById('groupAllBtn');
  const sleepAllBtn = document.getElementById('sleepAllBtn');
  const closeAllBtn = document.getElementById('closeAllBtn');
  const toggleAllBtn = document.getElementById('toggleAllBtn');

  listEl.innerHTML = '';

  if (domainList.length === 0) {
    summaryEl.textContent = 'Không có domain nào có >= 2 tab';
    groupAllBtn.disabled = true;
    sleepAllBtn.disabled = true;
    closeAllBtn.disabled = true;
    toggleAllBtn.disabled = true;
    listEl.innerHTML = '<div class="empty">Mỗi domain chỉ đang mở tối đa 1 tab.</div>';
    return;
  }

  const totalDuplicates = domainList.reduce((sum, d) => sum + d.duplicateCount, 0);
  const totalAwakeTabs = domainList.reduce((sum, d) => sum + d.awakeCount, 0);

  summaryEl.textContent = `${domainList.length} nhóm · ${totalDuplicates} trùng`;

  groupAllBtn.disabled = false;
  sleepAllBtn.disabled = totalAwakeTabs === 0;
  closeAllBtn.disabled = totalDuplicates === 0;
  toggleAllBtn.disabled = false;

  // 1. Gom tất cả về cửa sổ hiện tại
  groupAllBtn.onclick = async () => {
    for (let i = 0; i < domainList.length; i++) {
      await groupTabsToCurrentWindow(domainList[i], i);
    }
    scanTabs();
  };

  // 2. Ngủ đông toàn bộ (trừ tab đang mở hiện tại)
  sleepAllBtn.onclick = async () => {
    const allTabs = [];
    domainList.forEach((d) => {
      d.subGroups.forEach((sg) => {
        sg.tabs.forEach((t) => allTabs.push(t));
      });
    });
    await discardTabsSafely(allTabs, activeTabId);
    scanTabs();
  };

  // 3. Mở hết / Thu gọn accordion
  const isAnyCollapsed = domainList.some((d) => !expandedDomains.has(d.domain));
  toggleAllBtn.textContent = isAnyCollapsed ? 'Mở hết' : 'Thu gọn';

  toggleAllBtn.onclick = () => {
    if (isAnyCollapsed) {
      domainList.forEach((d) => expandedDomains.add(d.domain));
    } else {
      expandedDomains.clear();
    }
    render(domainList, activeTabId);
  };

  // 4. Đóng toàn bộ bản sao trùng
  closeAllBtn.onclick = async () => {
    const tabIdsToClose = [];
    domainList.forEach((d) => {
      d.subGroups.forEach((sg) => {
        if (sg.tabs.length > 1) {
          for (let i = 1; i < sg.tabs.length; i++) {
            tabIdsToClose.push(sg.tabs[i].id);
          }
        }
      });
    });
    if (tabIdsToClose.length > 0) {
      await chrome.tabs.remove(tabIdsToClose);
      scanTabs();
    }
  };

  // Render từng Domain Card
  domainList.forEach((domainEntry, domainIndex) => {
    const card = document.createElement('div');
    card.className = 'domain-card';
    if (expandedDomains.has(domainEntry.domain)) {
      card.classList.add('expanded');
    }

    const header = document.createElement('div');
    header.className = 'domain-header';
    header.onclick = () => {
      if (expandedDomains.has(domainEntry.domain)) {
        expandedDomains.delete(domainEntry.domain);
        card.classList.remove('expanded');
      } else {
        expandedDomains.add(domainEntry.domain);
        card.classList.add('expanded');
      }
      const stillAnyCollapsed = domainList.some((d) => !expandedDomains.has(d.domain));
      toggleAllBtn.textContent = stillAnyCollapsed ? 'Mở hết' : 'Thu gọn';
    };

    const leftDiv = document.createElement('div');
    leftDiv.className = 'domain-left';

    const arrow = document.createElement('span');
    arrow.className = 'arrow';
    arrow.textContent = '▶';

    const favicon = document.createElement('img');
    favicon.className = 'domain-favicon';
    favicon.src = domainEntry.favicon;

    const nameSpan = document.createElement('span');
    nameSpan.className = 'domain-name';
    nameSpan.textContent = domainEntry.domain;

    leftDiv.appendChild(arrow);
    leftDiv.appendChild(favicon);
    leftDiv.appendChild(nameSpan);

    const metaDiv = document.createElement('div');
    metaDiv.className = 'domain-meta';

    const countBadge = document.createElement('span');
    countBadge.className = 'domain-count';
    if (domainEntry.duplicateCount > 0) {
      countBadge.classList.add('has-dup');
      countBadge.textContent = `${domainEntry.totalTabs} tab · ${domainEntry.duplicateCount} trùng`;
    } else {
      countBadge.textContent = `${domainEntry.totalTabs} tab`;
    }
    metaDiv.appendChild(countBadge);

    // Nút Gom nhóm về cửa sổ hiện tại
    const groupDomainBtn = document.createElement('button');
    groupDomainBtn.className = 'btn-group-domain';
    groupDomainBtn.textContent = 'Gom';
    groupDomainBtn.title = `Kéo toàn bộ tab ${domainEntry.domain} về cửa sổ này và thu gọn`;
    groupDomainBtn.onclick = async (e) => {
      e.stopPropagation();
      await groupTabsToCurrentWindow(domainEntry, domainIndex);
      scanTabs();
    };
    metaDiv.appendChild(groupDomainBtn);

    // Nút Ngủ đông cả nhóm domain
    const sleepDomainBtn = document.createElement('button');
    sleepDomainBtn.className = 'btn-sleep-domain';
    sleepDomainBtn.textContent = '💤 Ngủ đông';
    sleepDomainBtn.disabled = domainEntry.awakeCount === 0;
    sleepDomainBtn.title =
      domainEntry.awakeCount > 0
        ? `Cho ngủ đông ${domainEntry.awakeCount} tab của ${domainEntry.domain} để giải phóng RAM`
        : 'Tất cả tab trong nhóm này đã ngủ đông';
    sleepDomainBtn.onclick = async (e) => {
      e.stopPropagation();
      const domainTabs = [];
      domainEntry.subGroups.forEach((sg) => {
        sg.tabs.forEach((t) => domainTabs.push(t));
      });
      await discardTabsSafely(domainTabs, activeTabId);
      scanTabs();
    };
    metaDiv.appendChild(sleepDomainBtn);

    // Nút Dọn bản sao trùng
    if (domainEntry.duplicateCount > 0) {
      const closeDupBtn = document.createElement('button');
      closeDupBtn.className = 'btn-close-domain';
      closeDupBtn.textContent = `Dọn ${domainEntry.duplicateCount}`;
      closeDupBtn.title = `Đóng ${domainEntry.duplicateCount} bản sao trùng của ${domainEntry.domain}`;
      closeDupBtn.onclick = async (e) => {
        e.stopPropagation();
        const ids = [];
        domainEntry.subGroups.forEach((sg) => {
          if (sg.tabs.length > 1) {
            for (let i = 1; i < sg.tabs.length; i++) {
              ids.push(sg.tabs[i].id);
            }
          }
        });
        await chrome.tabs.remove(ids);
        scanTabs();
      };
      metaDiv.appendChild(closeDupBtn);
    }

    header.appendChild(leftDiv);
    header.appendChild(metaDiv);
    card.appendChild(header);

    // Danh sách chi tiết từng tab bên trong Domain
    const body = document.createElement('div');
    body.className = 'domain-body';

    domainEntry.subGroups.forEach((sg) => {
      const isDuplicateGroup = sg.tabs.length > 1;
      const subGroupDiv = document.createElement('div');
      subGroupDiv.className = 'sub-group';
      if (isDuplicateGroup) {
        subGroupDiv.classList.add('is-dup');
      }

      if (isDuplicateGroup) {
        const subHeader = document.createElement('div');
        subHeader.className = 'sub-group-header';
        subHeader.innerHTML = `<span>Trùng path: ${sg.matchKey}</span><span>(${sg.tabs.length})</span>`;
        subGroupDiv.appendChild(subHeader);
      }

      sg.tabs.forEach((tab, index) => {
        const isCurrentActive = tab.id === activeTabId;
        const itemDiv = document.createElement('div');
        itemDiv.className = 'tab-item';
        if (tab.discarded) {
          itemDiv.classList.add('is-discarded');
        }

        const infoDiv = document.createElement('div');
        infoDiv.className = 'tab-info';
        infoDiv.title = tab.url;

        const tabIcon = document.createElement('img');
        tabIcon.src = tab.favIconUrl || DEFAULT_FAVICON;

        const titleSpan = document.createElement('span');
        titleSpan.className = 'tab-title';
        titleSpan.textContent = tab.title || tab.url;

        infoDiv.appendChild(tabIcon);
        infoDiv.appendChild(titleSpan);

        // Nhãn trạng thái: Đang xem / Ngủ đông / Gốc / Bản sao
        if (isCurrentActive) {
          const activeBadge = document.createElement('span');
          activeBadge.className = 'badge-active';
          activeBadge.textContent = 'Đang xem';
          infoDiv.appendChild(activeBadge);
        } else if (tab.discarded) {
          const sleepBadge = document.createElement('span');
          sleepBadge.className = 'badge-sleep';
          sleepBadge.textContent = 'Ngủ đông';
          infoDiv.appendChild(sleepBadge);
        }

        if (isDuplicateGroup) {
          const badge = document.createElement('span');
          if (index === 0) {
            badge.className = 'badge';
            badge.textContent = 'Gốc';
          } else {
            badge.className = 'badge-dup';
            badge.textContent = 'Bản sao';
          }
          infoDiv.appendChild(badge);
        }

        infoDiv.onclick = async () => {
          await chrome.tabs.update(tab.id, { active: true });
          await chrome.windows.update(tab.windowId, { focused: true });
        };

        // Nút thao tác từng tab: Ngủ đông (💤) + Đóng (×)
        const actionsDiv = document.createElement('div');
        actionsDiv.className = 'tab-actions';

        const sleepTabBtn = document.createElement('button');
        sleepTabBtn.className = 'btn-icon sleep';
        sleepTabBtn.textContent = '💤';
        sleepTabBtn.disabled = tab.discarded || isCurrentActive;
        sleepTabBtn.title = isCurrentActive
          ? 'Không thể ngủ đông tab đang xem'
          : tab.discarded
          ? 'Tab này đã ngủ đông'
          : 'Cho tab này ngủ đông để giải phóng RAM';
        sleepTabBtn.onclick = async () => {
          await discardTabsSafely([tab], activeTabId);
          scanTabs();
        };

        const closeBtn = document.createElement('button');
        closeBtn.className = 'btn-icon close';
        closeBtn.textContent = '×';
        closeBtn.title = 'Đóng tab này';
        closeBtn.onclick = async () => {
          await chrome.tabs.remove(tab.id);
          scanTabs();
        };

        actionsDiv.appendChild(sleepTabBtn);
        actionsDiv.appendChild(closeBtn);

        itemDiv.appendChild(infoDiv);
        itemDiv.appendChild(actionsDiv);
        subGroupDiv.appendChild(itemDiv);
      });

      body.appendChild(subGroupDiv);
    });

    card.appendChild(body);
    listEl.appendChild(card);
  });
}

document.addEventListener('DOMContentLoaded', scanTabs);
