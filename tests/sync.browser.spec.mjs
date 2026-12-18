import { test, expect } from '@playwright/test'
import { fixture, session } from './pocketbase.integration.test.mjs'

async function signIn(context, url, key = 'test-device-key') {
  await context.addInitScript((apiKey) => {
    localStorage.setItem('chat-demo:api-key', apiKey)
    localStorage.setItem('chat-demo:locale', 'en-US')
  }, key)
  const page = await context.newPage()
  await page.goto(url)
  await page.getByLabel('Email', { exact: true }).fill('owner@example.test')
  await page.getByLabel('Password', { exact: true }).fill('test-password-for-primary-user')
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible()
  return page
}
async function rename(page, title) {
  await page.getByRole('button', { name: 'More', exact: true }).first().click()
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click()
  const input = page.locator('input[class*="renameInput"]')
  await input.fill(title)
  await input.press('Enter')
}
async function records(pb) {
  return pb.collection('chat_sessions').getFullList({ filter: 'deleted=false' })
}

test('Forking an earlier reply syncs only its visible history and keeps its attachment', async ({
  browser,
}) => {
  const f = await fixture()
  const first = await browser.newContext()
  const second = await browser.newContext()
  try {
    const owner = f.client.authStore.record.id
    const project = await f.client.collection('chat_projects').create({ owner, name: 'Research' })
    const image = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6NtwAAAAASUVORK5CYII=',
      'base64'
    )
    const file = new FormData()
    file.set('owner', owner)
    file.set('fid', 'fork-image')
    file.set('mime', 'image/png')
    file.set('original', new Blob([image], { type: 'image/png' }), 'pixel.png')
    await f.client.collection('chat_files').create(file)

    const original = session()
    original.projectId = project.id
    original.messages[0].files = [
      {
        id: 'fork-image',
        serverId: 'file-api-fork-image',
        name: 'pixel.png',
        size: image.length,
        isImage: true,
        mimeType: 'image/png',
      },
    ]
    original.messages[2].selectedChildId = 'q2'
    original.messages.push(
      {
        id: 'q2',
        parentId: 'a2',
        selectedChildId: 'a3',
        role: 'user',
        content: 'Later question',
        files: [],
        createdAt: 4,
      },
      {
        id: 'a3',
        parentId: 'q2',
        role: 'assistant',
        blocks: [{ type: 'text', text: 'Later answer' }],
        createdAt: 5,
        model: 'deepseek-flash',
        prefix: true,
        status: 'done',
      }
    )
    await f.client.send('/api/ds-chat/save', {
      method: 'POST',
      body: { session: original, revision: 0 },
    })

    const laptop = await signIn(first, f.url)
    const phone = await signIn(second, f.url)
    await laptop.getByText('Shared history', { exact: true }).click()
    await expect(laptop.getByText('Later answer', { exact: true })).toBeVisible()
    await laptop.getByText('Alternate answer', { exact: true }).hover()
    await first.setOffline(true)
    await laptop.getByRole('button', { name: 'Fork from here', exact: true }).first().click({
      timeout: 4000,
    })
    await expect(laptop.getByText('Fork of Shared history', { exact: true }).first()).toBeVisible()
    await expect(laptop.getByText('Later answer', { exact: true })).toHaveCount(0)
    expect(await records(f.client)).toHaveLength(1)

    await first.setOffline(false)
    const newChat = phone.getByText('Fork of Shared history', { exact: true }).first()
    await expect(newChat).toBeVisible({ timeout: 12000 })
    await newChat.click()
    await expect(phone.getByText('Alternate answer', { exact: true })).toBeVisible()
    await expect(phone.getByText('First answer', { exact: true })).toHaveCount(0)
    await expect(phone.getByText('Later question', { exact: true })).toHaveCount(0)
    const syncedImage = phone.locator('img[src^="blob:"]').first()
    await expect(syncedImage).toBeVisible()
    await expect.poll(() => syncedImage.evaluate((img) => img.naturalWidth)).toBe(1)

    const saved = await records(f.client)
    const fork = saved.find((record) => record.sid !== original.id).payload
    const [question, reply] = fork.messages
    expect(fork.messages).toHaveLength(2)
    expect(fork.projectId).toBe(project.id)
    expect(fork.rootMessageId).toBe(question.id)
    expect(question.id).not.toBe('q1')
    expect(question.selectedChildId).toBe(reply.id)
    expect(reply.id).not.toBe('a2')
    expect(reply.parentId).toBe(question.id)
    expect(reply.selectedChildId).toBeUndefined()
    expect(saved.find((record) => record.sid === original.id).payload).toEqual(original)
    expect(await f.client.collection('chat_files').getFullList()).toHaveLength(1)

    await second.route('https://api.deepseek.com/anthropic/v1/messages', (route) => {
      if (route.request().method() === 'OPTIONS')
        return route.fulfill({
          status: 204,
          headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' },
        })
      return route.fulfill({
        contentType: 'text/event-stream',
        headers: { 'access-control-allow-origin': '*' },
        body: [
          { type: 'message_start', message: { id: 'fork-reply', model: 'deepseek-flash' } },
          {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'text', text: 'Fork follow-up' },
          },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
          { type: 'message_stop' },
        ]
          .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
          .join(''),
      })
    })
    const followUp = phone.waitForRequest(
      (request) =>
        request.method() === 'POST' && request.url() === 'https://api.deepseek.com/anthropic/v1/messages'
    )
    await phone.getByRole('textbox', { name: 'Enter a message' }).fill('Continue the fork')
    await phone.getByRole('button', { name: 'Send', exact: true }).click()
    const { messages } = (await followUp).postDataJSON()
    expect(
      messages
        .filter((message) => message.role === 'user' || message.role === 'assistant')
        .map(({ content }) =>
          typeof content === 'string'
            ? content
            : content.find((block) => block.type === 'text')?.text
        )
    ).toEqual(['Preserve branches', 'Alternate answer', 'Continue the fork'])
    await expect(phone.getByText('Fork follow-up', { exact: true })).toBeVisible()
    await expect
      .poll(async () => (await records(f.client)).find((record) => record.sid === fork.id)?.payload.messages.length)
      .toBe(4)
    expect((await records(f.client)).find((record) => record.sid === original.id).payload).toEqual(original)
  } finally {
    await first.close()
    await second.close()
    await f.close()
  }
})

test('Two devices sync branches, recover offline edits, and preserve conflicts as copies', async ({
  browser,
}) => {
  const f = await fixture()
  const first = await browser.newContext()
  const second = await browser.newContext()
  try {
    await f.client.send('/api/ds-chat/save', {
      method: 'POST',
      body: { session: session(), revision: 0 },
    })
    const laptop = await signIn(first, f.url, 'laptop-only-key')
    const phone = await signIn(second, f.url, 'phone-only-key')
    await laptop.getByText('Shared history', { exact: true }).click()
    await phone.getByText('Shared history', { exact: true }).click()
    await expect(laptop.getByText('Alternate answer', { exact: true })).toBeVisible()
    await expect(phone.getByText('Alternate answer', { exact: true })).toBeVisible()
    await rename(laptop, 'Renamed on laptop')
    await expect(phone.getByText('Renamed on laptop', { exact: true }).first()).toBeVisible({
      timeout: 12000,
    })
    {
      expect(await laptop.evaluate(() => localStorage.getItem('chat-demo:api-key'))).toBe(
        'laptop-only-key'
      )
      expect(await phone.evaluate(() => localStorage.getItem('chat-demo:api-key'))).toBe(
        'phone-only-key'
      )
      expect(JSON.stringify(await records(f.client))).not.toContain('laptop-only-key')
    }
    // An offline rename remains durable in IndexedDB even across a page reload.
    await first.setOffline(true)
    await rename(laptop, 'Offline laptop version')
    await expect(
      laptop.getByText('Offline · changes stay on this device until saved', { exact: true })
    ).toBeVisible()
    const pending = await laptop.evaluate(async () => {
      const auth = JSON.parse(localStorage.getItem('pocketbase_auth'))
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open(`ds-chat-recovery-${auth.record.id}`)
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      return new Promise((resolve) => {
        const request = db.transaction('pending').objectStore('pending').getAll()
        request.onsuccess = () => resolve(request.result)
      })
    })
    expect(pending[0].session.title).toBe('Offline laptop version')
    // The other device changes the same revision while the laptop is disconnected.
    await rename(phone, 'Phone wins original')
    await expect
      .poll(async () => (await records(f.client))[0].summary.title)
      .toBe('Phone wins original')
    await first.setOffline(false)
    await laptop.reload()
    await expect(laptop.getByText('Offline laptop version', { exact: true }).first()).toBeVisible()
    await expect(laptop.getByText('History has unsaved changes', { exact: true })).toBeVisible()
    await laptop
      .getByRole('button', { name: 'Save conflicting chats as copies', exact: true })
      .click()
    await expect.poll(async () => (await records(f.client)).length).toBe(2)
    const saved = await records(f.client)
    expect(saved.some((r) => r.summary.title === 'Phone wins original')).toBe(true)
    const copy = saved.find((r) => r.summary.title === 'Offline laptop version (conflict copy)')
    expect(copy.payload.messages).toHaveLength(3)
    await expect(
      phone.getByText('Offline laptop version (conflict copy)', { exact: true }).first()
    ).toBeVisible({ timeout: 12000 })
    // Responsive layout keeps synced content available on a phone-sized screen.
    await phone.getByText('Offline laptop version (conflict copy)', { exact: true }).first().click()
    await phone.setViewportSize({ width: 390, height: 844 })
    await expect(phone.getByText('Alternate answer', { exact: true })).toBeVisible()
    expect(
      await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
    ).toBe(true)
  } finally {
    await first.close()
    await second.close()
    await f.close()
  }
})

test('Sending a chat with an image syncs to another device and round-trips through ZIP import', async ({
  browser,
}) => {
  const f = await fixture()
  const first = await browser.newContext()
  const second = await browser.newContext()
  try {
    // Mock only the external inference service; all history/file requests hit real PocketBase.
    const events = [
      { type: 'message_start', message: { id: 'mock-reply', model: 'deepseek-flash' } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'A reply saved on your server.' },
      },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null, title: 'Image chat' },
      },
      { type: 'message_stop' },
    ]
    await first.route('https://api.deepseek.com/**', async (route) => {
      if (route.request().method() === 'OPTIONS')
        return route.fulfill({
          status: 204,
          headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' },
        })
      if (route.request().url().endsWith('/files'))
        return route.fulfill({
          json: {
            id: 'mock-image-file',
            type: 'file',
            size_bytes: 68,
            filename: 'pixel.png',
            mime_type: 'image/png',
          },
        })
      return route.fulfill({
        contentType: 'text/event-stream',
        headers: { 'access-control-allow-origin': '*' },
        body: events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''),
      })
    })
    const laptop = await signIn(first, f.url)
    const phone = await signIn(second, f.url)
    const image = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6NtwAAAAASUVORK5CYII=',
      'base64'
    )
    await laptop
      .locator('input[type=file]')
      .setInputFiles({ name: 'pixel.png', mimeType: 'image/png', buffer: image })
    await laptop
      .getByRole('textbox', { name: 'Enter a message' })
      .fill('Please describe this image.')
    await expect(laptop.getByRole('button', { name: 'Send', exact: true })).toBeEnabled()
    await laptop.getByRole('button', { name: 'Send', exact: true }).click()
    await expect(laptop.getByText('A reply saved on your server.', { exact: true })).toBeVisible()
    await expect
      .poll(async () => (await records(f.client))[0]?.payload.messages.at(-1).status)
      .toBe('done')
    await expect
      .poll(async () => (await f.client.collection('chat_files').getFullList()).length)
      .toBe(1)
    await expect(phone.getByText('Image chat', { exact: true })).toBeVisible({ timeout: 12000 })
    await phone.getByText('Image chat', { exact: true }).click()
    await expect(phone.getByText('A reply saved on your server.', { exact: true })).toBeVisible()
    const syncedImage = phone.locator('img[src^="blob:"]').first()
    await expect(syncedImage).toBeVisible()
    expect(await syncedImage.evaluate((img) => img.complete && img.naturalWidth > 0)).toBe(true)
    await laptop.getByRole('button', { name: 'Settings', exact: true }).click()
    await laptop.getByRole('tab', { name: 'Data', exact: true }).click()
    const downloadPromise = laptop.waitForEvent('download')
    await laptop.getByRole('button', { name: 'Download', exact: true }).click()
    const download = await downloadPromise
    const archive = await download.path()
    // Clear server history, then import the app's own ZIP to exercise tombstone restore.
    const current = await records(f.client)
    await f.client.send('/api/ds-chat/replace', {
      method: 'POST',
      body: { sessions: [], expected: current.map((r) => ({ sid: r.sid, revision: r.revision })) },
    })
    await expect(laptop.getByText('Image chat', { exact: true })).toHaveCount(0, { timeout: 12000 })
    await laptop.locator('input[accept*=".zip"]').setInputFiles(archive)
    await laptop.getByRole('button', { name: 'Import', exact: true }).click()
    await expect(laptop.getByText('Imported 1 chat', { exact: true })).toBeVisible()
    await expect.poll(async () => (await records(f.client)).length).toBe(1)
    expect((await records(f.client))[0].payload.messages[0].content).toBe(
      'Please describe this image.'
    )
    expect((await records(f.client))[0].payload.messages.at(-1).model).toBe('deepseek-flash')
    expect((await records(f.client))[0].payload.messages.at(-1).reasoningEffort).toBe('high')
    await expect(phone.getByText('Image chat', { exact: true }).first()).toBeVisible({
      timeout: 12000,
    })
  } finally {
    await first.close()
    await second.close()
    await f.close()
  }
})

test('Model and effort selections persist, reach the API, and stay attached to continued replies', async ({
  browser,
}) => {
  const f = await fixture()
  const context = await browser.newContext()
  const requests = []
  try {
    await context.route('https://api.deepseek.com/**', async (route) => {
      requests.push(route.request().postDataJSON())
      const events = [
        { type: 'message_start', message: { id: 'model-test', model: requests.at(-1).model } },
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: `Reply ${requests.length}` },
        },
        { type: 'content_block_stop', index: 0 },
        {
          type: 'message_delta',
          delta: {
            stop_reason: requests.length === 1 ? 'max_tokens' : 'end_turn',
            stop_sequence: null,
          },
        },
        { type: 'message_stop' },
      ]
      await route.fulfill({
        contentType: 'text/event-stream',
        headers: { 'access-control-allow-origin': '*' },
        body: events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''),
      })
    })
    const page = await signIn(context, f.url)
    const choose = async (section, option) => {
      await page.getByRole('button', { name: 'Model and reasoning', exact: true }).click()
      await page.getByRole('menuitem', { name: new RegExp(`^${section}`) }).click()
      await page.getByRole('menuitemradio', { name: new RegExp(`^${option}`) }).click()
    }
    const send = async (text, count) => {
      await page.getByRole('textbox', { name: 'Enter a message' }).fill(text)
      await page.getByRole('button', { name: 'Send', exact: true }).click()
      await expect.poll(() => requests.length).toBe(count)
      await expect
        .poll(async () => (await records(f.client))[0]?.payload.messages.at(-1).status)
        .toBe('done')
      await expect(
        page.getByRole('button', { name: 'Model and reasoning', exact: true })
      ).toBeEnabled()
    }
    await choose('Model', 'DeepSeek V4 Pro')
    await choose('Effort', 'Max')
    await page.reload()
    const picker = page.getByRole('button', { name: 'Model and reasoning', exact: true })
    await expect(picker).toContainText('DeepSeek V4 Pro')
    await expect(picker).toContainText('Max')
    await send('Test maximum effort', 1)
    expect(requests[0].model).toBe('deepseek-v4-pro')
    expect.soft(requests[0].messages).toEqual([{ role: 'user', content: 'Test maximum effort' }])
    expect.soft((await records(f.client))[0].payload.messages.at(-1).latestReminder).toBeUndefined()
    expect.soft(requests[0].tools).toBeUndefined()
    expect.soft(requests[0].title).toBeUndefined()
    expect.soft((await records(f.client))[0].summary.title).toBe('Test maximum effort')
    expect.soft(requests[0].safety_check).toBeUndefined()
    expect(requests[0].output_config).toEqual({ effort: 'max' })
    expect(requests[0].thinking).toEqual({ type: 'enabled' })
    expect((await records(f.client))[0].payload.messages.at(-1).reasoningEffort).toBe('max')
    await choose('Model', 'DeepSeek Flash')
    await choose('Effort', 'Low')
    await page.getByRole('button', { name: 'Continue', exact: true }).click()
    await expect.poll(() => requests.length).toBe(2)
    await expect(picker).toBeEnabled()
    expect(requests[1].model).toBe('deepseek-v4-pro')
    expect.soft(requests[1].messages.map((message) => message.role)).toEqual(['user', 'assistant'])
    expect.soft(requests[1].tools).toBeUndefined()
    expect.soft(requests[1].title).toBeUndefined()
    expect(requests[1].output_config).toEqual({ effort: 'max' })
    await send('Now use low effort', 3)
    expect(requests[2].model).toBe('deepseek-flash')
    expect(requests[2].safety_check).toEqual({ level: 'low' })
    expect.soft(requests[2].messages.at(-2).role).toBe('latest_reminder')
    expect(requests[2].tools.map((tool) => tool.type)).toEqual(['deepseek_read_url'])
    expect(requests[2].output_config).toEqual({ effort: 'low' })
    await choose('Effort', 'Off')
    await send('No reasoning', 4)
    expect(requests[3].thinking).toEqual({ type: 'disabled' })
    expect(requests[3]).not.toHaveProperty('output_config')
    await choose('Effort', 'High')
    await page.getByRole('button', { name: 'DeepThink', exact: true }).click()
    await expect(picker).toContainText('Off')
    await page.getByRole('button', { name: 'DeepThink', exact: true }).click()
    await expect(picker).toContainText('High')
    await send('High reasoning again', 5)
    expect(requests[4].output_config).toEqual({ effort: 'high' })
    await page.setViewportSize({ width: 390, height: 844 })
    await picker.click()
    const menu = page.getByRole('menu', { name: 'Model and reasoning', exact: true })
    await expect(menu).toBeVisible()
    const bounds = await menu.boundingBox()
    expect(bounds.x).toBeGreaterThanOrEqual(0)
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(390)
    await page.keyboard.press('Escape')
    await expect(menu).not.toBeVisible()
  } finally {
    await context.close()
    await f.close()
  }
})

test('Switching from Flash to Pro preserves text without replaying Flash tools', async ({
  browser,
}) => {
  const f = await fixture()
  const context = await browser.newContext()
  try {
    const requests = []
    const url = 'https://example.org/'
    const readLink = [
      {
        type: 'server_tool_use',
        name: 'deepseek_read_url',
        kind: 'read_link',
        id: 'read1',
        input: { action: 'read_link', url },
        caller: { type: 'direct' },
      },
      {
        type: 'web_fetch_tool_result',
        kind: 'read_link',
        tool_use_id: 'read1',
        signature: 'signed-page',
        content: {
          type: 'web_fetch_result',
          url,
          published_at: null,
          content: {
            type: 'document',
            title: 'Example',
            source: { type: 'text', media_type: 'text/plain', data: '' },
          },
        },
      },
    ]
    const search = [
      {
        type: 'server_tool_use',
        name: 'web_search',
        id: 'search1',
        input: { query: 'example' },
        caller: { type: 'direct' },
      },
      {
        type: 'web_search_tool_result',
        tool_use_id: 'search1',
        content: [
          {
            type: 'web_search_result',
            url,
            title: 'Example site',
            encrypted_content: 'opaque',
            page_age: null,
          },
          {
            type: 'web_search_result',
            url: 'mailto:example@example.org',
            title: 'Not a web page',
            encrypted_content: 'opaque',
            page_age: null,
          },
        ],
      },
    ]
    await context.route('https://api.deepseek.com/anthropic/v1/messages', async (route) => {
      const request = route.request().postDataJSON()
      requests.push(request)
      const n = requests.length
      const blocks = [
        ...(n === 1 ? readLink : n === 2 ? search : []),
        { type: 'text', text: `Answer ${n}` },
      ]
      const events = [
        { type: 'message_start', message: { id: `reply-${n}`, model: request.model } },
        ...blocks.flatMap((content_block, index) => [
          { type: 'content_block_start', index, content_block },
          { type: 'content_block_stop', index },
        ]),
        {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', ...(n === 1 ? { title: 'Link chat' } : {}) },
        },
        { type: 'message_stop' },
      ]
      await route.fulfill({
        contentType: 'text/event-stream',
        headers: { 'access-control-allow-origin': '*' },
        body: events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''),
      })
    })
    const page = await signIn(context, f.url)
    const picker = page.getByRole('button', { name: 'Model and reasoning', exact: true })
    const chooseModel = async (name) => {
      await picker.click()
      await page.getByRole('menuitem', { name: /^Model/ }).click()
      await page.getByRole('menuitemradio', { name }).click()
    }
    const send = async (text, n) => {
      await page.getByRole('textbox', { name: 'Enter a message' }).fill(text)
      await page.getByRole('button', { name: 'Send', exact: true }).click()
      await expect(page.getByText(`Answer ${n}`, { exact: true })).toBeVisible()
      await expect(picker).toBeEnabled()
      return requests[n - 1]
    }
    const flash = await send(`Read ${url}`, 1)
    expect(flash.messages.map((message) => message.role)).toEqual(['latest_reminder', 'user'])
    expect(flash.title).toEqual({ enabled: true })
    expect(flash.tools.map((tool) => tool.type)).toEqual(['deepseek_read_url'])

    await chooseModel(/^DeepSeek V4 Pro/)
    const toggle = page.getByRole('button', { name: 'Search', exact: true })
    await toggle.click()
    const pro = await send('Check with search', 2)
    expect(pro.model).toBe('deepseek-v4-pro')
    expect.soft(pro.messages.map((message) => message.role)).toEqual(['user', 'assistant', 'user'])
    expect.soft(pro.tools).toEqual([{ type: 'web_search_20250305', name: 'web_search' }])
    expect
      .soft(pro.messages.find((m) => m.role === 'assistant').content)
      .toEqual([{ type: 'text', text: 'Answer 1' }])
    await expect.soft(page.getByText('1 web page', { exact: true })).toBeVisible()
    await toggle.click()
    const offline = await send('Use only the conversation', 3)
    expect
      .soft(offline.messages.map((message) => message.role))
      .toEqual(['user', 'assistant', 'user', 'assistant', 'user'])
    expect.soft(offline.tools).toBeUndefined()
    expect.soft(JSON.stringify(offline.messages)).not.toContain('signed-page')
    await chooseModel(/^DeepSeek Flash/)
    await toggle.click()
    const back = await send('Read again', 4)
    expect(back.messages[0]).toEqual(flash.messages[0])
    expect(back.tools.map((tool) => tool.type)).toEqual([
      'deepseek_read_url',
      'deepseek_web_search',
    ])
    expect(back.messages.find((m) => m.role === 'assistant').content).toContainEqual(readLink[1])
    expect((await records(f.client))[0].summary.title).toBe('Link chat')
  } finally {
    await context.close()
    await f.close()
  }
})

test('Thoughts start collapsed and opening a long thought keeps its heading in view', async ({
  browser,
}) => {
  const f = await fixture()
  const context = await browser.newContext()
  try {
    const chat = session()
    const reply = chat.messages[2]
    reply.thinking = true
    reply.blocks.unshift({
      type: 'thinking',
      thinking: 'First step\n\n' + 'One more step.\n\n'.repeat(60),
      elapsedSeconds: 7,
    })
    await f.client.send('/api/ds-chat/save', {
      method: 'POST',
      body: { session: chat, revision: 0 },
    })
    const page = await signIn(context, f.url)
    await page.getByText(chat.title, { exact: true }).click()
    await expect(page.getByText('Alternate answer', { exact: true })).toBeVisible()
    const thought = page.getByText('First step', { exact: true })
    const toggle = page.getByRole('button', { name: 'Thought for 7 seconds' })
    await expect(thought).toBeHidden()
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await toggle.click()
    await expect(thought).toBeInViewport()
    await expect(toggle).toBeInViewport()
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    await toggle.press('Enter')
    await expect(thought).toBeHidden()
    await expect(page.getByText('Alternate answer', { exact: true })).toBeInViewport()
  } finally {
    await context.close()
    await f.close()
  }
})

test('Question navigation jumps within the visible branch on desktop and mobile', async ({
  browser,
}) => {
  const f = await fixture()
  const context = await browser.newContext()
  try {
    const chat = session()
    chat.messages[1].selectedChildId = 'other'
    chat.messages.push({
      id: 'other',
      parentId: 'a1',
      role: 'user',
      content: 'Hidden question',
      files: [],
      createdAt: 4,
    })
    let previous = chat.messages[2]
    for (let i = 2; i <= 18; i++) {
      previous.selectedChildId = `q${i}`
      const question = {
        id: `q${i}`,
        parentId: previous.id,
        selectedChildId: `answer${i}`,
        role: 'user',
        content: `Question ${i}`,
        files: [],
        createdAt: i * 2,
      }
      if (i === 5) {
        question.content = ''
        question.files = [
          {
            id: 'pdf',
            name: 'Notes.pdf',
            serverId: null,
            size: 10,
            isImage: false,
            mimeType: 'application/pdf',
          },
        ]
      }
      previous = {
        id: question.selectedChildId,
        parentId: question.id,
        role: 'assistant',
        status: 'done',
        blocks: [{ type: 'text', text: `Response ${i}` }],
        createdAt: i * 2 + 1,
      }
      chat.messages.push(question, previous)
    }
    await f.client.send('/api/ds-chat/save', {
      method: 'POST',
      body: { session: chat, revision: 0 },
    })
    const page = await signIn(context, f.url)
    await page.getByText(chat.title, { exact: true }).click()
    const trigger = page.getByRole('button', { name: 'Questions', exact: true })
    const nav = page.getByRole('navigation', { name: 'Questions' })
    const latest = page.getByText('Response 18', { exact: true })
    const first = page.getByText('Preserve branches', { exact: true })
    await expect(latest).toBeInViewport()
    await expect(first).not.toBeInViewport()
    for (const width of [1200, 390]) {
      await page.setViewportSize({ width, height: 760 })
      await expect(trigger).toBeVisible()
      await trigger.click()
      await expect(nav).toBeInViewport({ ratio: 1 })
      await expect(nav.getByText('Hidden question')).toHaveCount(0)
      await expect(nav.getByRole('button', { name: /Notes.pdf/ })).toBeVisible()
      const filter = nav.getByRole('searchbox')
      await filter.fill('question 4')
      await expect(nav.getByRole('button', { name: /Preserve branches/ })).toHaveCount(0)
      await nav.getByRole('button', { name: /Question 4/ }).click()
      await expect(nav).toBeHidden()
      await expect(page.getByText('Question 4', { exact: true })).toBeInViewport()
      await expect(latest).not.toBeInViewport()
      await trigger.click()
      await nav.getByRole('button', { name: /Preserve branches/ }).click()
      await expect(first).toBeInViewport()
      await trigger.click()
      await page.keyboard.press('Escape')
      await expect(nav).toBeHidden()
      await expect(first).toBeInViewport()
      await trigger.click()
      await nav.getByRole('button', { name: 'Back to latest' }).click()
      await expect(latest).toBeInViewport()
    }
    await page.setViewportSize({ width: 1200, height: 760 })
    await trigger.click()
    await nav.getByRole('button', { name: /Preserve branches/ }).click()
    await page.getByRole('button', { name: 'Previous version' }).click()
    await trigger.click()
    await expect(nav.getByRole('button', { name: /Hidden question/ })).toBeVisible()
    await expect(nav.getByRole('button', { name: /Question 4/ })).toHaveCount(0)
  } finally {
    await context.close()
    await f.close()
  }
})

test('Project folders sync, contain new chats, and keep chats when deleted', async ({
  browser,
}) => {
  const f = await fixture()
  const context = await browser.newContext()
  const second = await browser.newContext()
  try {
    await f.client.send('/api/ds-chat/save', {
      method: 'POST',
      body: { session: session(), revision: 0 },
    })
    await context.route('https://api.deepseek.com/**', (route) =>
      route.fulfill({
        contentType: 'text/event-stream',
        headers: { 'access-control-allow-origin': '*' },
        body: [
          { type: 'message_start', message: { id: 'reply', model: 'deepseek-flash' } },
          { type: 'message_delta', delta: { stop_reason: 'end_turn', title: 'Folder chat' } },
          { type: 'message_stop' },
        ]
          .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
          .join(''),
      })
    )
    const page = await signIn(context, f.url)
    const phone = await signIn(second, f.url)
    await page.getByRole('button', { name: 'New folder', exact: true }).click()
    await page.getByRole('textbox', { name: 'Folder name' }).fill('Research')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(
      page.getByRole('button', { name: 'New chat in Research', exact: true })
    ).toBeVisible()
    await expect(
      phone.getByRole('button', { name: 'New chat in Research', exact: true })
    ).toBeVisible({ timeout: 12000 })
    const [project] = await f.client.collection('chat_projects').getFullList()
    await page.reload()
    await page.getByRole('button', { name: 'New chat in Research', exact: true }).click()
    await page.getByRole('textbox', { name: 'Enter a message' }).fill('A chat inside this folder')
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    await expect
      .poll(
        async () =>
          (await records(f.client))
            .find((r) => r.payload.projectId === project.id)
            ?.payload.messages.at(-1)?.status
      )
      .toBe('done')
    expect(
      (await records(f.client)).find((r) => r.payload.projectId === project.id).summary.projectId
    ).toBe(project.id)
    // Move an existing conversation using its menu.
    const existing = page.getByText('Shared history', { exact: true }).locator('..')
    await existing.hover()
    await existing.getByRole('button', { name: 'More', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Move to folder', exact: true }).click()
    await page.getByRole('combobox', { name: 'Move to folder' }).selectOption(project.id)
    await page.getByRole('button', { name: 'Move chat', exact: true }).click()
    await expect
      .poll(
        async () =>
          (await records(f.client)).find((r) => r.sid === 'test-conversation').summary.projectId
      )
      .toBe(project.id)
    await page.getByRole('button', { name: 'Rename folder: Research', exact: true }).click()
    await page.getByRole('textbox', { name: 'Folder name' }).fill('Work')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByRole('button', { name: 'New chat in Work', exact: true })).toBeVisible()
    await expect(phone.getByRole('button', { name: 'New chat in Work', exact: true })).toBeVisible({
      timeout: 12000,
    })
    await page.getByRole('button', { name: 'Delete folder: Work', exact: true }).click()
    await page.getByRole('button', { name: 'Delete', exact: true }).click()
    await expect(page.getByRole('button', { name: 'New chat in Work', exact: true })).toHaveCount(0)
    await expect(page.getByText('Shared history', { exact: true })).toBeVisible()
    expect(await records(f.client)).toHaveLength(2)
    await page.reload()
    await expect(page.getByText('Shared history', { exact: true })).toBeVisible()
  } finally {
    await second.close()
    await context.close()
    await f.close()
  }
})
