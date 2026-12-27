// Pure Node.js generator for the zero-token Apple Shortcut (导入DKBot.shortcut).
// Produces the Share Sheet workflow that pairs via POST /oauth/device
// (supporting personal member_pin auto-approval and iCloud Drive/Shortcuts token sync),
// dynamically lists available Bots via MCP list_bots, uploads images/PDFs/files via
// POST /v1/uploads, and sends text + attachment_ids via send_message.
// Zero external dependencies; contains zero credentials.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeConnectBaseUrl } from './connect-templates.js'

const PLIST_REAL_TAG = Symbol('plist-real')

const SHORTCUTS_DIR_PARAM = {
  displayName: 'Shortcuts',
  fileLocation: {
    WFFileLocationType: 'Shortcuts',
    relativeSubpath: '',
  },
  filename: 'Documents',
}

function plistReal(value) {
  return { [PLIST_REAL_TAG]: Number(value) }
}

function plainTokenStr(text) {
  return {
    Value: { string: String(text) },
    WFSerializationType: 'WFTextTokenString',
  }
}

function varTokenStr(prefix, attachment, suffix = '') {
  const offset = prefix.length
  return {
    Value: {
      string: `${prefix}\ufffc${suffix}`,
      attachmentsByRange: { [`{${offset}, 1}`]: attachment },
    },
    WFSerializationType: 'WFTextTokenString',
  }
}

function multiTokenStr(parts) {
  let text = ''
  const attachments = {}
  let offset = 0
  for (const part of parts) {
    if (typeof part === 'string') {
      text += part
      offset += part.length
    } else {
      text += '\ufffc'
      attachments[`{${offset}, 1}`] = part
      offset += 1
    }
  }
  const value = { string: text }
  if (Object.keys(attachments).length > 0) value.attachmentsByRange = attachments
  return { Value: value, WFSerializationType: 'WFTextTokenString' }
}

function actionOutputAtt(uuid, name) {
  return { OutputUUID: uuid, Type: 'ActionOutput', OutputName: name }
}

function variableAtt(varName) {
  return { VariableName: varName, Type: 'Variable' }
}

function attachmentParam(att) {
  return { Value: att, WFSerializationType: 'WFTextTokenAttachment' }
}

function dictFieldValue(items) {
  return {
    Value: { WFDictionaryFieldValueItems: items },
    WFSerializationType: 'WFDictionaryFieldValue',
  }
}

function dictItem(itemType, key, value) {
  return {
    WFItemType: itemType,
    WFKey: plainTokenStr(key),
    WFValue: value,
  }
}

function condParam(outputUuid, outputName, op, numVal) {
  return {
    Value: {
      WFActionParameterFilterPrefix: 1,
      WFContentPredicateBoundedDate: false,
      WFActionParameterFilterTemplates: [
        {
          WFCondition: op,
          WFNumberValue: String(numVal),
          WFInput: {
            Type: 'Variable',
            Variable: attachmentParam(actionOutputAtt(outputUuid, outputName)),
          },
        },
      ],
    },
    WFSerializationType: 'WFContentPredicateTableTemplate',
  }
}

function jsonHeaders() {
  return dictFieldValue([
    dictItem(0, 'Content-Type', plainTokenStr('application/json')),
    dictItem(0, 'Accept', plainTokenStr('application/json')),
  ])
}

function mcpHeaders(tokenVarName) {
  return dictFieldValue([
    dictItem(0, 'Content-Type', plainTokenStr('application/json')),
    dictItem(0, 'Accept', plainTokenStr('application/json')),
    dictItem(0, 'MCP-Protocol-Version', plainTokenStr('2025-11-25')),
    dictItem(0, 'Authorization', varTokenStr('Bearer ', variableAtt(tokenVarName))),
  ])
}

function uid(n) {
  return `40000000-0000-4000-8000-${String(n).padStart(12, '0')}`
}

function gid(n) {
  return `50000000-0000-4000-8000-${String(n).padStart(12, '0')}`
}

function step(name, params = {}) {
  return { WFWorkflowActionIdentifier: `is.workflow.actions.${name}`, WFWorkflowActionParameters: params }
}

function valueStep(id, input, key) {
  return step('getvalueforkey', {
    UUID: uid(id), WFGetDictionaryValueType: 'Value', WFDictionaryKey: key, WFInput: attachmentParam(input),
  })
}

function countStep(id, input) {
  return step('count', { UUID: uid(id), WFCountType: 'Items', Input: attachmentParam(input) })
}

function whenCount(group, id, op, value, ...steps) {
  return [
    step('conditional', { GroupingIdentifier: gid(group), WFControlFlowMode: 0, WFConditions: condParam(uid(id), 'Count', op, value) }),
    ...steps,
    step('conditional', { GroupingIdentifier: gid(group), WFControlFlowMode: 2, UUID: uid(100 + group) }),
  ]
}

// One selection per invocation, before reading/uploading any attachment. Never
// interpolate the selected label (or the user's text) into the JSON template.
function sharePicker(content, target) {
  const value = id => actionOutputAtt(uid(id), 'Dictionary Value')
  const setAction = id => step('setvariable', { WFVariableName: 'ShareAction', WFInput: attachmentParam(value(id)) })
  const choice = actionOutputAtt(uid(93), 'Selected Item')
  return [
    valueStep(105, content, 'share_defaults'),
    valueStep(89, value(105), varTokenStr('', target)),
    setAction(89),
    valueStep(90, content, 'share_actions'),
    valueStep(91, value(90), varTokenStr('', target)),
    countStep(92, value(91)),
    ...whenCount(15, 92, 2, '1',
      step('choosefromlist', {
        UUID: uid(93), WFChooseFromListActionPrompt: varTokenStr('', variableAtt('SelectedBotName'), ' · 如何处理这次分享？'),
        WFChooseFromListActionSelectMultiple: false, WFInput: attachmentParam(value(91)),
      }),
      countStep(94, choice),
      ...whenCount(16, 94, 0, '1', step('exit')),
      valueStep(95, content, 'share_ids'),
      valueStep(96, value(95), varTokenStr('', target)),
      valueStep(97, value(96), varTokenStr('', choice)),
      setAction(97),
    ),
    countStep(104, variableAtt('ShareAction')),
    ...whenCount(17, 104, 0, '1', step('exit')),
  ]
}

export function canSignShortcut() {
  return process.platform === 'darwin' && existsSync('/usr/bin/shortcuts')
}

export function buildZeroTokenShortcutWorkflow({ publicBaseUrl, generic = false } = {}) {
  const baseUrl = generic ? '' : normalizeConnectBaseUrl(publicBaseUrl).publicBaseUrl

  const U_BASE = uid(1)
  const U_SHARED = uid(2)
  const U_FILE = uid(3)
  const U_FILE_TXT = uid(4)
  const U_TOK_LEN0 = uid(5)
  const U_DEV_NAME = uid(6)
  const U_ASK_NAME = uid(7)
  const U_ASK_PIN = uid(8)
  const U_DEV_HTTP = uid(9)
  const U_DIRECT_TOK = uid(10)
  const U_DIRECT_TXT = uid(11)
  const U_DIRECT_LEN = uid(12)
  const U_SAVE_DIRECT = uid(13)
  const U_REQ_ID = uid(14)
  const U_POLL_SEC = uid(15)
  const U_REQ_TXT = uid(16)
  const U_REQ_LEN = uid(17)
  const U_POLL_NOTIFY = uid(18)
  const U_CUR_TXT = uid(19)
  const U_CUR_LEN = uid(20)
  const U_DELAY = uid(21)
  const U_POLL_HTTP = uid(22)
  const U_POLL_TOK = uid(23)
  const U_POLL_TOK_TXT = uid(24)
  const U_POLL_TOK_LEN = uid(25)
  const U_SAVE_POLL = uid(26)
  const U_END_POLL_TOK = uid(27)
  const U_END_CUR_CHK = uid(28)
  const U_END_REPEAT = uid(29)
  const U_END_REQ_CHK = uid(30)
  const U_END_DIRECT = uid(31)
  const U_END_NEED_AUTH = uid(32)
  const U_FINAL_TXT = uid(33)
  const U_FINAL_LEN = uid(34)
  const U_FAIL_NOTIFY = uid(35)
  const U_END_FINAL_CHK = uid(36)

  const U_LIST_HTTP = uid(37)
  const U_RES = uid(38)
  const U_SC = uid(39)
  const U_BOTS = uid(40)
  const U_COUNT = uid(41)
  const U_ZERO_NOTIFY = uid(42)
  const U_ZERO_END = uid(43)
  const U_EMPTY_DICT = uid(44)
  const U_ITEM_NAME = uid(45)
  const U_ITEM_ID = uid(46)
  const U_UPDATED_DICT = uid(47)
  const U_LOOP_END = uid(48)
  const U_ALL_NAMES = uid(49)
  const U_CHOSEN_MULTI = uid(50)
  const U_CHOSEN_SINGLE = uid(51)
  const U_PICK_END = uid(52)
  const U_TARGET_ID = uid(53)
  const U_TS = uid(54)
  const U_SEND_HTTP = uid(55)
  const U_NOTIFY = uid(56)
  const U_TEXT_LIST = uid(57)
  const U_ATT_LIST = uid(58)
  const U_ITEM_TYPE = uid(59)
  const U_TYPE_MATCH = uid(60)
  const U_TYPE_CNT = uid(61)
  const U_ITEM_TEXT = uid(62)
  const U_ITEM_NAME_PROP = uid(63)
  const U_ITEM_EXT_PROP = uid(64)
  const U_EXT_LEN = uid(65)
  const U_FULL_NAME = uid(66)
  const U_BARE_NAME = uid(67)
  const U_END_EXT = uid(68)
  const U_ENC_NAME = uid(69)
  const U_UPLOAD_HTTP = uid(70)
  const U_UPLOAD_ID = uid(71)
  const U_UPLOAD_ID_TXT = uid(72)
  const U_UPLOAD_ID_LEN = uid(73)
  const U_QUOTED_ID = uid(74)
  const U_END_UPLOAD_CHK = uid(75)
  const U_END_TYPE_CHK = uid(76)
  const U_END_MEDIA_LOOP = uid(77)
  const U_COMBINED_TEXT = uid(78)
  const U_JOINED_ATTS = uid(79)
  const U_ARGS_JSON = uid(80)
  const U_ARGS_D0 = uid(81)
  const U_ARGS_D1 = uid(82)
  const U_ARGS_D2 = uid(83)
  const U_ARGS_D3 = uid(84)
  const U_RPC_JSON = uid(88)

  const G_NEED_AUTH = gid(1)
  const G_DIRECT = gid(2)
  const G_REQ_CHK = gid(3)
  const G_REPEAT = gid(4)
  const G_CUR_CHK = gid(5)
  const G_POLL_TOK = gid(6)
  const G_FINAL_CHK = gid(7)
  const G_ZERO = gid(8)
  const G_LOOP = gid(9)
  const G_PICK = gid(10)
  const G_MEDIA_LOOP = gid(11)
  const G_TYPE_CHK = gid(12)
  const G_EXT_CHK = gid(13)
  const G_UPLOAD_CHK = gid(14)

  const baseAtt = actionOutputAtt(U_BASE, '服务地址')
  // Public imports must never read the desktop export's token or another gateway's token.
  const tokenPath = generic
    ? varTokenStr('dk-bots-', actionOutputAtt(uid(108), '服务标识'), '.txt')
    : 'dk-bots-token.txt'

  const actions = [
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.gettext',
      WFWorkflowActionParameters: {
        UUID: generic ? uid(106) : U_BASE,
        CustomOutputName: generic ? '网关地址' : '服务地址',
        WFTextActionText: baseUrl,
      },
    },
    ...(generic ? [
      // Keep the HTTPS base, dropping a trailing slash or the MCP endpoint suffix.
      step('text.match', {
        UUID: uid(109), CustomOutputName: '地址匹配',
        WFMatchTextPattern: '^https://(?:[a-zA-Z0-9.-]+|\\[[a-fA-F0-9:]+\\])(?::[0-9]{1,5})?(?:/(?!mcp/*$)[a-zA-Z0-9._~-]+)*(?=(?:/mcp)?/*$)',
        WFMatchTextCaseSensitive: true,
        text: varTokenStr('', actionOutputAtt(uid(106), '网关地址')),
      }),
      countStep(107, actionOutputAtt(uid(109), '地址匹配')),
      ...whenCount(19, 107, 0, '1',
        step('notification', {
          WFNotificationActionTitle: '请设置 DK Bots 网关地址',
          WFNotificationActionBody: '编辑快捷指令，在第一项「文本」中填写管理员提供的 HTTPS 地址。',
        }),
        step('exit'),
      ),
      step('gettext', {
        UUID: U_BASE, CustomOutputName: '服务地址',
        WFTextActionText: varTokenStr('', actionOutputAtt(uid(109), '地址匹配')),
      }),
      step('hash', {
        UUID: uid(108), CustomOutputName: '服务标识',
        WFHashType: 'SHA256', WFInput: attachmentParam(baseAtt),
      }),
    ] : []),
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.documentpicker.open',
      WFWorkflowActionParameters: {
        UUID: U_FILE,
        WFFileErrorIfNotFound: false,
        WFGetFolderContents: false,
        WFFile: SHORTCUTS_DIR_PARAM,
        WFGetFilePath: tokenPath,
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.gettext',
      WFWorkflowActionParameters: {
        UUID: U_FILE_TXT,
        WFTextActionText: varTokenStr('', actionOutputAtt(U_FILE, 'File')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.setvariable',
      WFWorkflowActionParameters: {
        WFVariableName: 'SavedToken',
        WFInput: attachmentParam(actionOutputAtt(U_FILE_TXT, 'Text')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.count',
      WFWorkflowActionParameters: {
        UUID: U_TOK_LEN0,
        CustomOutputName: '凭证长度',
        WFCountType: 'Characters',
        Input: attachmentParam(variableAtt('SavedToken')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
      WFWorkflowActionParameters: {
        GroupingIdentifier: G_NEED_AUTH,
        WFControlFlowMode: 0,
        WFConditions: condParam(U_TOK_LEN0, '凭证长度', 0, '10'),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.getdevicedetails',
      WFWorkflowActionParameters: {
        UUID: U_DEV_NAME,
        WFDeviceDetail: 'Device Name',
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.ask',
      WFWorkflowActionParameters: {
        UUID: U_ASK_NAME,
        CustomOutputName: 'ApplicantName',
        WFAskActionPrompt: '首次连接 DKBot：请输入你的用户名（如 alice）',
        WFInputType: 'Text',
        WFAllowsMultilineText: false,
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.ask',
      WFWorkflowActionParameters: {
        UUID: U_ASK_PIN,
        CustomOutputName: 'MemberPin',
        WFAskActionPrompt: '个人短口令 PIN（4位以上：首次可自设，已有口令免审直通；留空则等中台批准）',
        WFInputType: 'Text',
        WFAllowsMultilineText: false,
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.downloadurl',
      WFWorkflowActionParameters: {
        UUID: U_DEV_HTTP,
        CustomOutputName: '配对响应',
        WFURL: varTokenStr('', baseAtt, '/oauth/device'),
        WFHTTPMethod: 'POST',
        ShowHeaders: true,
        WFHTTPHeaders: jsonHeaders(),
        WFHTTPBodyType: 'JSON',
        WFJSONValues: dictFieldValue([
          dictItem(0, 'applicant_name', varTokenStr('', actionOutputAtt(U_ASK_NAME, 'ApplicantName'))),
          dictItem(0, 'member_pin', varTokenStr('', actionOutputAtt(U_ASK_PIN, 'MemberPin'))),
          dictItem(0, 'client_name', multiTokenStr(['Shortcut (', actionOutputAtt(U_DEV_NAME, 'Device Name'), ')'])),
        ]),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.getvalueforkey',
      WFWorkflowActionParameters: {
        UUID: U_DIRECT_TOK,
        WFGetDictionaryValueType: 'Value',
        WFDictionaryKey: 'access_token',
        WFInput: attachmentParam(actionOutputAtt(U_DEV_HTTP, '配对响应')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.gettext',
      WFWorkflowActionParameters: {
        UUID: U_DIRECT_TXT,
        WFTextActionText: varTokenStr('', actionOutputAtt(U_DIRECT_TOK, 'Dictionary Value')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.count',
      WFWorkflowActionParameters: {
        UUID: U_DIRECT_LEN,
        CustomOutputName: '直通凭证长度',
        WFCountType: 'Characters',
        Input: attachmentParam(actionOutputAtt(U_DIRECT_TXT, 'Text')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
      WFWorkflowActionParameters: {
        GroupingIdentifier: G_DIRECT,
        WFControlFlowMode: 0,
        WFConditions: condParam(U_DIRECT_LEN, '直通凭证长度', 2, '10'),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.documentpicker.save',
      WFWorkflowActionParameters: {
        UUID: U_SAVE_DIRECT,
        WFInput: attachmentParam(actionOutputAtt(U_DIRECT_TXT, 'Text')),
        WFFolder: SHORTCUTS_DIR_PARAM,
        WFAskWhereToSave: false,
        WFFileDestinationPath: tokenPath,
        WFSaveFileOverwrite: true,
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.setvariable',
      WFWorkflowActionParameters: {
        WFVariableName: 'SavedToken',
        WFInput: attachmentParam(actionOutputAtt(U_DIRECT_TXT, 'Text')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
      WFWorkflowActionParameters: {
        GroupingIdentifier: G_DIRECT,
        WFControlFlowMode: 1,
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.getvalueforkey',
      WFWorkflowActionParameters: {
        UUID: U_REQ_ID,
        CustomOutputName: 'RequestId',
        WFGetDictionaryValueType: 'Value',
        WFDictionaryKey: 'request_id',
        WFInput: attachmentParam(actionOutputAtt(U_DEV_HTTP, '配对响应')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.getvalueforkey',
      WFWorkflowActionParameters: {
        UUID: U_POLL_SEC,
        CustomOutputName: 'PollSecret',
        WFGetDictionaryValueType: 'Value',
        WFDictionaryKey: 'poll_secret',
        WFInput: attachmentParam(actionOutputAtt(U_DEV_HTTP, '配对响应')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.gettext',
      WFWorkflowActionParameters: {
        UUID: U_REQ_TXT,
        WFTextActionText: varTokenStr('', actionOutputAtt(U_REQ_ID, 'RequestId')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.count',
      WFWorkflowActionParameters: {
        UUID: U_REQ_LEN,
        CustomOutputName: '申请ID长度',
        WFCountType: 'Characters',
        Input: attachmentParam(actionOutputAtt(U_REQ_TXT, 'Text')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
      WFWorkflowActionParameters: {
        GroupingIdentifier: G_REQ_CHK,
        WFControlFlowMode: 0,
        WFConditions: condParam(U_REQ_LEN, '申请ID长度', 2, '3'),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.notification',
      WFWorkflowActionParameters: {
        UUID: U_POLL_NOTIFY,
        WFNotificationActionTitle: '已向中台提交接入申请',
        WFNotificationActionBody: '请在 60 秒内于中台「设置 → 对外访问」点击批准',
        WFNotificationActionSound: false,
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.repeat.count',
      WFWorkflowActionParameters: {
        GroupingIdentifier: G_REPEAT,
        WFControlFlowMode: 0,
        WFRepeatCount: plistReal(30),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.gettext',
      WFWorkflowActionParameters: {
        UUID: U_CUR_TXT,
        WFTextActionText: varTokenStr('', variableAtt('SavedToken')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.count',
      WFWorkflowActionParameters: {
        UUID: U_CUR_LEN,
        CustomOutputName: '当前凭证长度',
        WFCountType: 'Characters',
        Input: attachmentParam(actionOutputAtt(U_CUR_TXT, 'Text')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
      WFWorkflowActionParameters: {
        GroupingIdentifier: G_CUR_CHK,
        WFControlFlowMode: 0,
        WFConditions: condParam(U_CUR_LEN, '当前凭证长度', 0, '10'),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.delay',
      WFWorkflowActionParameters: {
        UUID: U_DELAY,
        WFDelayTime: plistReal(2),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.downloadurl',
      WFWorkflowActionParameters: {
        UUID: U_POLL_HTTP,
        CustomOutputName: '轮询响应',
        WFURL: varTokenStr('', baseAtt, '/oauth/device/poll'),
        WFHTTPMethod: 'POST',
        ShowHeaders: true,
        WFHTTPHeaders: jsonHeaders(),
        WFHTTPBodyType: 'JSON',
        WFJSONValues: dictFieldValue([
          dictItem(0, 'request_id', varTokenStr('', actionOutputAtt(U_REQ_ID, 'RequestId'))),
          dictItem(0, 'poll_secret', varTokenStr('', actionOutputAtt(U_POLL_SEC, 'PollSecret'))),
        ]),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.getvalueforkey',
      WFWorkflowActionParameters: {
        UUID: U_POLL_TOK,
        WFGetDictionaryValueType: 'Value',
        WFDictionaryKey: 'access_token',
        WFInput: attachmentParam(actionOutputAtt(U_POLL_HTTP, '轮询响应')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.gettext',
      WFWorkflowActionParameters: {
        UUID: U_POLL_TOK_TXT,
        WFTextActionText: varTokenStr('', actionOutputAtt(U_POLL_TOK, 'Dictionary Value')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.count',
      WFWorkflowActionParameters: {
        UUID: U_POLL_TOK_LEN,
        CustomOutputName: '轮询凭证长度',
        WFCountType: 'Characters',
        Input: attachmentParam(actionOutputAtt(U_POLL_TOK_TXT, 'Text')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
      WFWorkflowActionParameters: {
        GroupingIdentifier: G_POLL_TOK,
        WFControlFlowMode: 0,
        WFConditions: condParam(U_POLL_TOK_LEN, '轮询凭证长度', 2, '10'),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.documentpicker.save',
      WFWorkflowActionParameters: {
        UUID: U_SAVE_POLL,
        WFInput: attachmentParam(actionOutputAtt(U_POLL_TOK_TXT, 'Text')),
        WFFolder: SHORTCUTS_DIR_PARAM,
        WFAskWhereToSave: false,
        WFFileDestinationPath: tokenPath,
        WFSaveFileOverwrite: true,
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.setvariable',
      WFWorkflowActionParameters: {
        WFVariableName: 'SavedToken',
        WFInput: attachmentParam(actionOutputAtt(U_POLL_TOK_TXT, 'Text')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
      WFWorkflowActionParameters: {
        GroupingIdentifier: G_POLL_TOK,
        WFControlFlowMode: 2,
        UUID: U_END_POLL_TOK,
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
      WFWorkflowActionParameters: {
        GroupingIdentifier: G_CUR_CHK,
        WFControlFlowMode: 2,
        UUID: U_END_CUR_CHK,
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.repeat.count',
      WFWorkflowActionParameters: {
        GroupingIdentifier: G_REPEAT,
        WFControlFlowMode: 2,
        UUID: U_END_REPEAT,
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
      WFWorkflowActionParameters: {
        GroupingIdentifier: G_REQ_CHK,
        WFControlFlowMode: 2,
        UUID: U_END_REQ_CHK,
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
      WFWorkflowActionParameters: {
        GroupingIdentifier: G_DIRECT,
        WFControlFlowMode: 2,
        UUID: U_END_DIRECT,
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
      WFWorkflowActionParameters: {
        GroupingIdentifier: G_NEED_AUTH,
        WFControlFlowMode: 2,
        UUID: U_END_NEED_AUTH,
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.gettext',
      WFWorkflowActionParameters: {
        UUID: U_FINAL_TXT,
        WFTextActionText: varTokenStr('', variableAtt('SavedToken')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.count',
      WFWorkflowActionParameters: {
        UUID: U_FINAL_LEN,
        CustomOutputName: '最终凭证长度',
        WFCountType: 'Characters',
        Input: attachmentParam(actionOutputAtt(U_FINAL_TXT, 'Text')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
      WFWorkflowActionParameters: {
        GroupingIdentifier: G_FINAL_CHK,
        WFControlFlowMode: 0,
        WFConditions: condParam(U_FINAL_LEN, '最终凭证长度', 0, '10'),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.notification',
      WFWorkflowActionParameters: {
        UUID: U_FAIL_NOTIFY,
        WFNotificationActionTitle: '导入DKBot：接入未通过',
        WFNotificationActionBody: '口令不正确或中台尚未批准，批准后重新分享即可',
        WFNotificationActionSound: false,
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.exit',
      WFWorkflowActionParameters: {},
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
      WFWorkflowActionParameters: {
        GroupingIdentifier: G_FINAL_CHK,
        WFControlFlowMode: 2,
        UUID: U_END_FINAL_CHK,
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.downloadurl',
      WFWorkflowActionParameters: {
        UUID: U_LIST_HTTP,
        CustomOutputName: '列表响应',
        WFURL: varTokenStr('', baseAtt, '/mcp'),
        WFHTTPMethod: 'POST',
        ShowHeaders: true,
        WFHTTPHeaders: mcpHeaders('SavedToken'),
        WFHTTPBodyType: 'JSON',
        WFJSONValues: dictFieldValue([
          dictItem(0, 'jsonrpc', plainTokenStr('2.0')),
          dictItem(3, 'id', plainTokenStr('1')),
          dictItem(0, 'method', plainTokenStr('tools/call')),
          dictItem(1, 'params', dictFieldValue([
            dictItem(0, 'name', plainTokenStr('list_bots')),
            dictItem(1, 'arguments', dictFieldValue([dictItem(0, 'view', plainTokenStr('share'))])),
          ])),
        ]),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.getvalueforkey',
      WFWorkflowActionParameters: {
        UUID: U_RES,
        WFGetDictionaryValueType: 'Value',
        WFDictionaryKey: 'result',
        WFInput: attachmentParam(actionOutputAtt(U_LIST_HTTP, '列表响应')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.getvalueforkey',
      WFWorkflowActionParameters: {
        UUID: U_SC,
        WFGetDictionaryValueType: 'Value',
        WFDictionaryKey: 'structuredContent',
        WFInput: attachmentParam(actionOutputAtt(U_RES, 'Dictionary Value')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.getvalueforkey',
      WFWorkflowActionParameters: {
        UUID: U_BOTS,
        CustomOutputName: '可用Bot列表',
        WFGetDictionaryValueType: 'Value',
        WFDictionaryKey: 'bots',
        WFInput: attachmentParam(actionOutputAtt(U_SC, 'Dictionary Value')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.count',
      WFWorkflowActionParameters: {
        UUID: U_COUNT,
        CustomOutputName: '入口数量',
        WFCountType: 'Items',
        Input: attachmentParam(actionOutputAtt(U_BOTS, '可用Bot列表')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
      WFWorkflowActionParameters: {
        GroupingIdentifier: G_ZERO,
        WFControlFlowMode: 0,
        WFConditions: condParam(U_COUNT, '入口数量', 0, '1'),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.notification',
      WFWorkflowActionParameters: {
        UUID: U_ZERO_NOTIFY,
        WFNotificationActionTitle: '导入DKBot：暂无可用入口',
        WFNotificationActionBody: generic
          ? '请核对网关地址、网络和管理员分配的 Bot 权限。'
          : '请检查网络、授权，或删除 iCloud/Shortcuts/dk-bots-token.txt 后重新配对',
        WFNotificationActionSound: false,
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.exit',
      WFWorkflowActionParameters: {},
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
      WFWorkflowActionParameters: {
        GroupingIdentifier: G_ZERO,
        WFControlFlowMode: 2,
        UUID: U_ZERO_END,
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.dictionary',
      WFWorkflowActionParameters: {
        UUID: U_EMPTY_DICT,
        WFItems: dictFieldValue([]),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.setvariable',
      WFWorkflowActionParameters: {
        WFVariableName: 'BotMap',
        WFInput: attachmentParam(actionOutputAtt(U_EMPTY_DICT, 'Dictionary')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.repeat.each',
      WFWorkflowActionParameters: {
        GroupingIdentifier: G_LOOP,
        WFControlFlowMode: 0,
        WFInput: attachmentParam(actionOutputAtt(U_BOTS, '可用Bot列表')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.getvalueforkey',
      WFWorkflowActionParameters: {
        UUID: U_ITEM_NAME,
        CustomOutputName: '当前Bot名',
        WFGetDictionaryValueType: 'Value',
        WFDictionaryKey: 'name',
        WFInput: attachmentParam(variableAtt('Repeat Item')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.getvalueforkey',
      WFWorkflowActionParameters: {
        UUID: U_ITEM_ID,
        CustomOutputName: '当前BotID',
        WFGetDictionaryValueType: 'Value',
        WFDictionaryKey: 'id',
        WFInput: attachmentParam(variableAtt('Repeat Item')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.setvalueforkey',
      WFWorkflowActionParameters: {
        UUID: U_UPDATED_DICT,
        WFDictionary: attachmentParam(variableAtt('BotMap')),
        WFDictionaryKey: varTokenStr('', actionOutputAtt(U_ITEM_NAME, '当前Bot名')),
        WFDictionaryValue: varTokenStr('', actionOutputAtt(U_ITEM_ID, '当前BotID')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.setvariable',
      WFWorkflowActionParameters: {
        WFVariableName: 'BotMap',
        WFInput: attachmentParam(actionOutputAtt(U_UPDATED_DICT, 'Dictionary')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.repeat.each',
      WFWorkflowActionParameters: {
        GroupingIdentifier: G_LOOP,
        WFControlFlowMode: 2,
        UUID: U_LOOP_END,
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.getvalueforkey',
      WFWorkflowActionParameters: {
        UUID: U_ALL_NAMES,
        CustomOutputName: '全部入口名',
        WFGetDictionaryValueType: 'All Keys',
        WFInput: attachmentParam(variableAtt('BotMap')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
      WFWorkflowActionParameters: {
        GroupingIdentifier: G_PICK,
        WFControlFlowMode: 0,
        WFConditions: condParam(U_COUNT, '入口数量', 2, '1'),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.choosefromlist',
      WFWorkflowActionParameters: {
        UUID: U_CHOSEN_MULTI,
        WFChooseFromListActionPrompt: '导入到哪个 DKBot？',
        WFChooseFromListActionSelectMultiple: false,
        WFInput: attachmentParam(actionOutputAtt(U_ALL_NAMES, '全部入口名')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.setvariable',
      WFWorkflowActionParameters: {
        WFVariableName: 'SelectedBotName',
        WFInput: attachmentParam(actionOutputAtt(U_CHOSEN_MULTI, 'Selected Item')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
      WFWorkflowActionParameters: {
        GroupingIdentifier: G_PICK,
        WFControlFlowMode: 1,
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.getitemfromlist',
      WFWorkflowActionParameters: {
        UUID: U_CHOSEN_SINGLE,
        WFItemSpecifier: 'First Item',
        WFInput: attachmentParam(actionOutputAtt(U_ALL_NAMES, '全部入口名')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.setvariable',
      WFWorkflowActionParameters: {
        WFVariableName: 'SelectedBotName',
        WFInput: attachmentParam(actionOutputAtt(U_CHOSEN_SINGLE, 'Item from List')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
      WFWorkflowActionParameters: {
        GroupingIdentifier: G_PICK,
        WFControlFlowMode: 2,
        UUID: U_PICK_END,
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.getvalueforkey',
      WFWorkflowActionParameters: {
        UUID: U_TARGET_ID,
        CustomOutputName: '目标SessionID',
        WFGetDictionaryValueType: 'Value',
        WFDictionaryKey: varTokenStr('', variableAtt('SelectedBotName')),
        WFInput: attachmentParam(variableAtt('BotMap')),
      },
    },
    ...sharePicker(actionOutputAtt(U_SC, 'Dictionary Value'), actionOutputAtt(U_TARGET_ID, '目标SessionID')),
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.format.date',
      WFWorkflowActionParameters: {
        UUID: U_TS,
        CustomOutputName: '时间戳',
        WFDate: varTokenStr('', { Type: 'CurrentDate' }),
        WFDateFormatStyle: 'Custom',
        WFDateFormat: 'yyyyMMddHHmmssSSS',
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.list',
      WFWorkflowActionParameters: {
        UUID: U_TEXT_LIST,
        WFItems: [],
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.setvariable',
      WFWorkflowActionParameters: {
        WFVariableName: 'TextParts',
        WFInput: attachmentParam(actionOutputAtt(U_TEXT_LIST, 'List')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.list',
      WFWorkflowActionParameters: {
        UUID: U_ATT_LIST,
        WFItems: [],
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.setvariable',
      WFWorkflowActionParameters: {
        WFVariableName: 'QuotedAttIds',
        WFInput: attachmentParam(actionOutputAtt(U_ATT_LIST, 'List')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.repeat.each',
      WFWorkflowActionParameters: {
        GroupingIdentifier: G_MEDIA_LOOP,
        WFControlFlowMode: 0,
        WFInput: attachmentParam({ Type: 'ExtensionInput' }),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.getitemtype',
      WFWorkflowActionParameters: {
        UUID: U_ITEM_TYPE,
        CustomOutputName: '内容类型',
        WFInput: attachmentParam(variableAtt('Repeat Item')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.text.match',
      WFWorkflowActionParameters: {
        UUID: U_TYPE_MATCH,
        CustomOutputName: '文本类型匹配',
        WFMatchTextPattern: '^(URL|Text|Rich text|Article|Safari.*|文本|多信息文本|文章)$',
        WFMatchTextCaseSensitive: false,
        text: varTokenStr('', actionOutputAtt(U_ITEM_TYPE, '内容类型')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.count',
      WFWorkflowActionParameters: {
        UUID: U_TYPE_CNT,
        CustomOutputName: '匹配数',
        WFCountType: 'Items',
        Input: attachmentParam(actionOutputAtt(U_TYPE_MATCH, '文本类型匹配')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
      WFWorkflowActionParameters: {
        GroupingIdentifier: G_TYPE_CHK,
        WFControlFlowMode: 0,
        WFConditions: condParam(U_TYPE_CNT, '匹配数', 2, '0'),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.gettext',
      WFWorkflowActionParameters: {
        UUID: U_ITEM_TEXT,
        WFTextActionText: varTokenStr('', variableAtt('Repeat Item')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.appendvariable',
      WFWorkflowActionParameters: {
        WFVariableName: 'TextParts',
        WFInput: attachmentParam(actionOutputAtt(U_ITEM_TEXT, 'Text')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
      WFWorkflowActionParameters: {
        GroupingIdentifier: G_TYPE_CHK,
        WFControlFlowMode: 1,
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.properties.files',
      WFWorkflowActionParameters: {
        UUID: U_ITEM_NAME_PROP,
        CustomOutputName: '文件主名',
        WFContentItemPropertyName: 'Name',
        WFInput: attachmentParam(variableAtt('Repeat Item')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.properties.files',
      WFWorkflowActionParameters: {
        UUID: U_ITEM_EXT_PROP,
        CustomOutputName: '扩展名',
        WFContentItemPropertyName: 'File Extension',
        WFInput: attachmentParam(variableAtt('Repeat Item')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.count',
      WFWorkflowActionParameters: {
        UUID: U_EXT_LEN,
        CustomOutputName: '扩展名长度',
        WFCountType: 'Characters',
        Input: attachmentParam(actionOutputAtt(U_ITEM_EXT_PROP, '扩展名')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
      WFWorkflowActionParameters: {
        GroupingIdentifier: G_EXT_CHK,
        WFControlFlowMode: 0,
        WFConditions: condParam(U_EXT_LEN, '扩展名长度', 2, '0'),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.gettext',
      WFWorkflowActionParameters: {
        UUID: U_FULL_NAME,
        WFTextActionText: multiTokenStr([
          actionOutputAtt(U_ITEM_NAME_PROP, '文件主名'),
          '.',
          actionOutputAtt(U_ITEM_EXT_PROP, '扩展名'),
        ]),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.setvariable',
      WFWorkflowActionParameters: {
        WFVariableName: 'UploadName',
        WFInput: attachmentParam(actionOutputAtt(U_FULL_NAME, 'Text')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
      WFWorkflowActionParameters: {
        GroupingIdentifier: G_EXT_CHK,
        WFControlFlowMode: 1,
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.gettext',
      WFWorkflowActionParameters: {
        UUID: U_BARE_NAME,
        WFTextActionText: varTokenStr('', actionOutputAtt(U_ITEM_NAME_PROP, '文件主名')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.setvariable',
      WFWorkflowActionParameters: {
        WFVariableName: 'UploadName',
        WFInput: attachmentParam(actionOutputAtt(U_BARE_NAME, 'Text')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
      WFWorkflowActionParameters: {
        GroupingIdentifier: G_EXT_CHK,
        WFControlFlowMode: 2,
        UUID: U_END_EXT,
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.urlencode',
      WFWorkflowActionParameters: {
        UUID: U_ENC_NAME,
        CustomOutputName: '编码文件名',
        WFEncodeMode: 'Encode',
        WFInput: varTokenStr('', variableAtt('UploadName')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.downloadurl',
      WFWorkflowActionParameters: {
        UUID: U_UPLOAD_HTTP,
        CustomOutputName: '上传响应',
        WFURL: multiTokenStr([baseAtt, '/v1/uploads?filename=', actionOutputAtt(U_ENC_NAME, '编码文件名')]),
        WFHTTPMethod: 'POST',
        ShowHeaders: true,
        WFHTTPHeaders: dictFieldValue([
          dictItem(0, 'Accept', plainTokenStr('application/json')),
          dictItem(0, 'Authorization', varTokenStr('Bearer ', variableAtt('SavedToken'))),
        ]),
        WFHTTPBodyType: 'File',
        WFRequestVariable: attachmentParam(variableAtt('Repeat Item')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.getvalueforkey',
      WFWorkflowActionParameters: {
        UUID: U_UPLOAD_ID,
        CustomOutputName: '附件ID',
        WFGetDictionaryValueType: 'Value',
        WFDictionaryKey: 'attachment_id',
        WFInput: attachmentParam(actionOutputAtt(U_UPLOAD_HTTP, '上传响应')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.gettext',
      WFWorkflowActionParameters: {
        UUID: U_UPLOAD_ID_TXT,
        WFTextActionText: varTokenStr('', actionOutputAtt(U_UPLOAD_ID, '附件ID')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.count',
      WFWorkflowActionParameters: {
        UUID: U_UPLOAD_ID_LEN,
        CustomOutputName: '附件ID长度',
        WFCountType: 'Characters',
        Input: attachmentParam(actionOutputAtt(U_UPLOAD_ID_TXT, 'Text')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
      WFWorkflowActionParameters: {
        GroupingIdentifier: G_UPLOAD_CHK,
        WFControlFlowMode: 0,
        WFConditions: condParam(U_UPLOAD_ID_LEN, '附件ID长度', 2, '0'),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.gettext',
      WFWorkflowActionParameters: {
        UUID: U_QUOTED_ID,
        WFTextActionText: varTokenStr('"', actionOutputAtt(U_UPLOAD_ID_TXT, 'Text'), '"'),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.appendvariable',
      WFWorkflowActionParameters: {
        WFVariableName: 'QuotedAttIds',
        WFInput: attachmentParam(actionOutputAtt(U_QUOTED_ID, 'Text')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
      WFWorkflowActionParameters: {
        GroupingIdentifier: G_UPLOAD_CHK,
        WFControlFlowMode: 2,
        UUID: U_END_UPLOAD_CHK,
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
      WFWorkflowActionParameters: {
        GroupingIdentifier: G_TYPE_CHK,
        WFControlFlowMode: 2,
        UUID: U_END_TYPE_CHK,
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.repeat.each',
      WFWorkflowActionParameters: {
        GroupingIdentifier: G_MEDIA_LOOP,
        WFControlFlowMode: 2,
        UUID: U_END_MEDIA_LOOP,
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.text.combine',
      WFWorkflowActionParameters: {
        UUID: U_COMBINED_TEXT,
        CustomOutputName: '合并文本',
        WFTextSeparator: 'New Lines',
        text: attachmentParam(variableAtt('TextParts')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.text.combine',
      WFWorkflowActionParameters: {
        UUID: U_JOINED_ATTS,
        CustomOutputName: '附件ID序列',
        WFTextSeparator: 'Custom',
        WFTextCustomSeparator: ',',
        text: attachmentParam(variableAtt('QuotedAttIds')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.gettext',
      WFWorkflowActionParameters: {
        UUID: U_ARGS_JSON,
        CustomOutputName: '参数模板JSON',
        WFTextActionText: multiTokenStr([
          '{"wait_ms":1000,"idempotency_key":"ios-', actionOutputAtt(U_TS, '时间戳'),
          '","share_action":"', variableAtt('ShareAction'),
          '","attachment_ids":[', actionOutputAtt(U_JOINED_ATTS, '附件ID序列'), ']}',
        ]),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.detect.dictionary',
      WFWorkflowActionParameters: {
        UUID: U_ARGS_D0,
        WFInput: attachmentParam(actionOutputAtt(U_ARGS_JSON, '参数模板JSON')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.setvalueforkey',
      WFWorkflowActionParameters: {
        UUID: U_ARGS_D1,
        WFDictionary: attachmentParam(actionOutputAtt(U_ARGS_D0, 'Dictionary')),
        WFDictionaryKey: plainTokenStr('bot'),
        WFDictionaryValue: varTokenStr('', actionOutputAtt(U_TARGET_ID, '目标SessionID')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.setvalueforkey',
      WFWorkflowActionParameters: {
        UUID: U_ARGS_D2,
        WFDictionary: attachmentParam(actionOutputAtt(U_ARGS_D1, 'Dictionary')),
        WFDictionaryKey: plainTokenStr('thread_key'),
        WFDictionaryValue: varTokenStr('ios-', actionOutputAtt(U_TS, '时间戳')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.setvalueforkey',
      WFWorkflowActionParameters: {
        UUID: U_ARGS_D3,
        WFDictionary: attachmentParam(actionOutputAtt(U_ARGS_D2, 'Dictionary')),
        WFDictionaryKey: plainTokenStr('text'),
        WFDictionaryValue: varTokenStr('', actionOutputAtt(U_COMBINED_TEXT, '合并文本')),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.gettext',
      WFWorkflowActionParameters: {
        UUID: U_RPC_JSON,
        CustomOutputName: '请求体',
        WFTextActionText: varTokenStr(
          '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"send_message","arguments":',
          actionOutputAtt(U_ARGS_D3, 'Dictionary'),
          '}}',
        ),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.downloadurl',
      WFWorkflowActionParameters: {
        UUID: U_SEND_HTTP,
        CustomOutputName: '发送响应',
        WFURL: varTokenStr('', baseAtt, '/mcp'),
        WFHTTPMethod: 'POST',
        ShowHeaders: true,
        WFHTTPHeaders: mcpHeaders('SavedToken'),
        WFHTTPBodyType: 'File',
        WFRequestVariable: attachmentParam(actionOutputAtt(U_RPC_JSON, '请求体')),
      },
    },
    valueStep(98, actionOutputAtt(U_SEND_HTTP, '发送响应'), 'result'),
    valueStep(99, actionOutputAtt(uid(98), 'Dictionary Value'), 'structuredContent'),
    valueStep(100, actionOutputAtt(uid(99), 'Dictionary Value'), 'run_id'),
    countStep(101, actionOutputAtt(uid(100), 'Dictionary Value')),
    ...whenCount(18, 101, 0, '1',
      step('notification', {
        WFNotificationActionTitle: '没有收到发送确认',
        WFNotificationActionBody: '请在桌面端核对外部对话、入口设置和授权。',
        WFNotificationActionSound: false,
      }),
      step('exit'),
    ),
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.notification',
      WFWorkflowActionParameters: {
        UUID: U_NOTIFY,
        WFNotificationActionTitle: varTokenStr('已发送到', variableAtt('SelectedBotName')),
        WFNotificationActionBody: varTokenStr('会话 ios-', actionOutputAtt(U_TS, '时间戳')),
        WFNotificationActionSound: false,
      },
    },
  ]

  return {
    WFWorkflowMinimumClientVersionString: '900',
    WFWorkflowMinimumClientVersion: 900,
    WFWorkflowClientVersion: '4018.0.4',
    WFWorkflowIcon: {
      WFWorkflowIconStartColor: 463140863,
      WFWorkflowIconGlyphNumber: 61440,
    },
    WFWorkflowHasOutputFallback: false,
    WFWorkflowHasShortcutInputVariables: true,
    WFWorkflowTypes: ['ActionExtension'],
    WFQuickActionSurfaces: [],
    WFWorkflowOutputContentItemClasses: [],
    WFWorkflowInputContentItemClasses: [
      'WFURLContentItem',
      'WFStringContentItem',
      'WFRichTextContentItem',
      'WFSafariWebPageContentItem',
      'WFArticleContentItem',
      'WFImageContentItem',
      'WFPDFContentItem',
      'WFGenericFileContentItem',
      'WFAVAssetContentItem',
      'WFPhotoMediaContentItem',
    ],
    WFWorkflowNoInputBehavior: {
      Name: 'WFWorkflowNoInputBehaviorAskForInput',
      Parameters: { ItemClass: 'WFStringContentItem' },
    },
    WFWorkflowImportQuestions: [
      {
        ActionIndex: 0,
        Category: 'Parameter',
        ParameterKey: 'WFTextActionText',
        Text: generic ? '请输入管理员提供的 DK Bots 网关地址（以 https:// 开头）' : 'DKBot 服务公网地址（默认无需修改）：',
      },
    ],
    WFWorkflowActions: actions,
  }
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function serializePlistValue(val, indent = '') {
  if (typeof val === 'boolean') return `${indent}<${val ? 'true' : 'false'}/>`
  if (val && typeof val === 'object' && Object.prototype.hasOwnProperty.call(val, PLIST_REAL_TAG)) {
    const num = val[PLIST_REAL_TAG]
    const formatted = Number.isInteger(num) ? `${num}.0` : String(num)
    return `${indent}<real>${formatted}</real>`
  }
  if (typeof val === 'number') {
    if (Number.isInteger(val)) return `${indent}<integer>${val}</integer>`
    return `${indent}<real>${val}</real>`
  }
  if (typeof val === 'string') {
    return `${indent}<string>${escapeXml(val)}</string>`
  }
  if (Array.isArray(val)) {
    if (val.length === 0) return `${indent}<array/>`
    const inner = val.map(item => serializePlistValue(item, `${indent}\t`)).join('\n')
    return `${indent}<array>\n${inner}\n${indent}</array>`
  }
  if (val && typeof val === 'object') {
    const entries = Object.entries(val).filter(([, v]) => v !== undefined)
    if (entries.length === 0) return `${indent}<dict/>`
    const inner = entries.map(([k, v]) => `${indent}\t<key>${escapeXml(k)}</key>\n${serializePlistValue(v, `${indent}\t`)}`).join('\n')
    return `${indent}<dict>\n${inner}\n${indent}</dict>`
  }
  throw new TypeError(`Unsupported plist value type: ${typeof val}`)
}

export function toShortcutPlistXml(workflow) {
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    serializePlistValue(workflow, ''),
    '</plist>',
    '',
  ].join('\n')
  if (xml.includes('dke_live_')) {
    throw new Error('Zero-token shortcut must not contain credential literals.')
  }
  return xml
}

export function buildShortcutFile({ publicBaseUrl, generic = false, sign = true } = {}) {
  const workflow = buildZeroTokenShortcutWorkflow({ publicBaseUrl, generic })
  const baseUrl = generic ? null : normalizeConnectBaseUrl(publicBaseUrl).publicBaseUrl
  const xml = toShortcutPlistXml(workflow)
  const actionCount = workflow.WFWorkflowActions.length

  if (!sign) {
    return {
      signed: false,
      filename: generic ? 'DK-Bots-unsigned.shortcut' : '导入DKBot-unsigned.shortcut',
      publicBaseUrl: baseUrl,
      actionCount,
      bytes: Buffer.from(xml, 'utf8'),
    }
  }

  if (!canSignShortcut()) {
    throw Object.assign(
      new Error('Signing .shortcut files requires macOS (/usr/bin/shortcuts).'),
      { status: 501, code: 'edge/shortcut-sign-unsupported' },
    )
  }

  const workDir = mkdtempSync(join(tmpdir(), 'dke-shortcut-'))
  try {
    const unsignedPath = join(workDir, 'unsigned.shortcut')
    const signedPath = join(workDir, 'signed.shortcut')
    writeFileSync(unsignedPath, xml, { mode: 0o600 })
    if (existsSync('/usr/bin/plutil')) {
      execFileSync('/usr/bin/plutil', ['-convert', 'binary1', unsignedPath], { stdio: 'pipe', timeout: 15_000 })
    }
    execFileSync('/usr/bin/shortcuts', [
      'sign',
      '--mode',
      'anyone',
      '--input',
      unsignedPath,
      '--output',
      signedPath,
    ], { stdio: 'pipe', timeout: 30_000 })
    const bytes = readFileSync(signedPath)
    if (bytes.subarray(0, 4).toString('ascii') !== 'AEA1') {
      throw new Error('Signed shortcut is missing expected AEA1 header.')
    }
    if (bytes.includes(Buffer.from('dke_live_'))) {
      throw new Error('Zero-token shortcut must not contain credential literals.')
    }
    return {
      signed: true,
      filename: generic ? 'DK-Bots.shortcut' : '导入DKBot.shortcut',
      publicBaseUrl: baseUrl,
      actionCount,
      bytes,
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}
