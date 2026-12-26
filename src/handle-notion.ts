import { consola } from 'consola';
import dayjs from 'dayjs';
import dotenv from 'dotenv';
import { Client } from '@notionhq/client';
import { type CreatePageParameters } from '@notionhq/client/build/src/api-endpoints';
import scrapyDouban from './handle-douban';
import { getDatabaseId, sleep, buildPropertyValue } from './utils';
import { PropertyTypeMap, EMOJI } from './const';
import DB_PROPERTIES from '../cols.json';
import {
  ItemCategory,
  type FeedItem,
  type NotionUrlPropType,
  type DB_PROPERTIES_KEYS,
  type FailedItem,
} from './types';

// https://github.com/makenotion/notion-sdk-js/issues/280#issuecomment-1178523498
type EmojiRequest = Extract<CreatePageParameters['icon'], { type?: 'emoji'; }>['emoji'];

dotenv.config();

const notionVersion = '2025-09-03';
const notionToken = process.env.NOTION_TOKEN;
if (!notionToken) {
  throw new Error('NOTION_TOKEN is not set.');
}

const notion = new Client({
  auth: notionToken,
  notionVersion,
});

if (
  typeof notion.databases?.retrieve !== 'function' ||
  typeof notion.dataSources?.query !== 'function' ||
  typeof notion.pages?.create !== 'function'
) {
  throw new Error(`Notion client is missing required APIs for version ${notionVersion}.`);
}
/**
 * Sync completed RSS items to their corresponding Notion databases.
 */
export async function handleNotion(feeds: FeedItem[]): Promise<void> {
  const feedsByCategory: Partial<Record<ItemCategory, FeedItem[]>> = {};
  for (const feed of feeds) {
    (feedsByCategory[feed.category] ??= []).push(feed);
  }

  const failedItems: FailedItem[] = [];
  for (const [category, categorizedFeeds] of Object.entries(feedsByCategory) as [ItemCategory, FeedItem[]][]) {
    try {
      failedItems.push(...(await syncNotionDB(categorizedFeeds, category) ?? []));
    } catch (error) {
      consola.error(`Failed to handle ${category} feeds.`, error);
      process.exit(1);
    }
  }

  if (failedItems.length) {
    consola.warn('Failed to handle the following feeds to insert into Notion:');
    for (const item of failedItems) {
      consola.warn(`${item.title}: ${item.link}`);
    }
    process.exit(1);
  }
}

async function syncNotionDB(categorizedFeeds: FeedItem[], category: ItemCategory): Promise<FailedItem[] | undefined> {
  if (categorizedFeeds.length === 0) {
    consola.info(`No new ${category} feeds.`);
    return;
  }

  const databaseId = getDatabaseId(category);
  if (!databaseId) {
    consola.warn(`No notion database id for ${category}`);
    return;
  }

  consola.start(`Handling ${category} feeds...`);

  const database = await notion.databases.retrieve({ database_id: databaseId });
  if (!('data_sources' in database) || database.data_sources.length === 0) {
    throw new Error(`No data source found in Notion database ${databaseId}.`);
  }
  const dataSource = await notion.dataSources.retrieve({
    data_source_id: database.data_sources[0].id,
  });
  if (!('properties' in dataSource)) {
    throw new Error(`Could not retrieve properties for Notion data source ${database.data_sources[0].id}.`);
  }

  const queryItems = await notion.dataSources.query({
    data_source_id: dataSource.id,
    filter: {
      or: categorizedFeeds.map((item) => ({
        property: DB_PROPERTIES.ITEM_LINK,
        url: { contains: item.id },
      })),
    },
  }).catch((error) => {
    consola.error(`Failed to query ${category} database to check already inserted items.`, error);
    process.exit(1);
  });

  const alreadyInsertedItems = new Set(queryItems.results.map((item) => {
    if ('properties' in item) {
      return (item.properties[DB_PROPERTIES.ITEM_LINK] as NotionUrlPropType).url;
    }
    return undefined;
  }).filter((link): link is string => Boolean(link)));

  const newFeeds = categorizedFeeds.filter((item) => !alreadyInsertedItems.has(item.link));
  consola.info(`There are total ${newFeeds.length} new ${category} item(s) need to insert.`);

  const failedItems: FailedItem[] = [];
  for (const feed of newFeeds) {
    try {
      const itemData = await scrapyDouban(feed.link, category);
      itemData[DB_PROPERTIES.ITEM_LINK] = feed.link;
      itemData[DB_PROPERTIES.RATING] = feed.rating;
      itemData[DB_PROPERTIES.RATING_DATE] = dayjs(feed.time).format('YYYY-MM-DD');
      itemData[DB_PROPERTIES.COMMENTS] = feed.comment;

      const successful = await addItemToNotion(
        itemData,
        category,
        dataSource.id,
        Object.keys(dataSource.properties),
      );
      if (!successful) {
        failedItems.push({
          link: feed.link,
          title: itemData[DB_PROPERTIES.NAME] as string,
        });
      }
      await sleep(1000);
    } catch (error) {
      consola.error(`Failed to process ${feed.link}.`, error);
      continue;
    }
  }

  if (failedItems.length) {
    consola.error(`Failed to insert ${failedItems.length} items into ${category} Notion database.`);
  }
  consola.success(`${category} feeds done.`);
  consola.log('====================');
  return failedItems;
}

async function addItemToNotion(
  itemData: Record<string, string | string[] | number | null | undefined>,
  category: ItemCategory,
  dataSourceId: string,
  dataSourceProperties: string[],
): Promise<boolean> {
  consola.start('Going to insert ', itemData[DB_PROPERTIES.RATING_DATE], itemData[DB_PROPERTIES.NAME]);

  try {
    const properties: Record<string, any> = {};
    const keys = Object.keys(DB_PROPERTIES) as DB_PROPERTIES_KEYS[];
    keys.shift();
    for (const key of keys) {
      const value = itemData[DB_PROPERTIES[key]];
      if (value) {
        properties[DB_PROPERTIES[key]] = buildPropertyValue(value, PropertyTypeMap[key], DB_PROPERTIES[key]);
      }
    }

    for (const property of Object.keys(properties)) {
      if (!dataSourceProperties.includes(property)) {
        delete properties[property];
      }
    }

    const postData: CreatePageParameters = {
      parent: {
        type: 'data_source_id',
        data_source_id: dataSourceId,
      },
      icon: {
        type: 'emoji',
        emoji: EMOJI[category] as EmojiRequest,
      },
      properties,
    };

    const cover = properties[DB_PROPERTIES.POSTER] || properties[DB_PROPERTIES.COVER];
    if (cover) {
      postData.cover = {
        type: 'external',
        external: { url: cover.files[0]?.external?.url },
      };
    }

    const response = await notion.pages.create(postData);
    if (response.id) {
      consola.success(
        `${itemData[DB_PROPERTIES.NAME]}[${itemData[DB_PROPERTIES.ITEM_LINK]}] page inserted into Notion database.`,
      );
    }
    return true;
  } catch (error) {
    consola.error(
      `Failed to create ${itemData[DB_PROPERTIES.NAME]} (${itemData[DB_PROPERTIES.ITEM_LINK]}) with error:`,
      error,
    );
    return false;
  }
}

export default handleNotion;
