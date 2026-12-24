#!/usr/bin/env node
/**
 * 表情包零 FFmpeg 跨格式 dHash 前置查重 + 桌宠与主人私聊人设自动对齐/防精分串台回归测试
 * (scripts/test-sticker-dedup-and-pet-persona-sync.mjs)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import {
  computeImageDHash,
  computeImageDHashDetailed,
  computeImageDHashDetailedAsync,
  findDuplicateStickers,
  hammingDistanceHex,
  importStickerBatch,
  importStickerBatchAsync,
} from '../src/sticker-ops.js';
import {
  applyStickerNote,
  filterStickerEntries,
  findSticker,
  getStickerPrivacyScope,
  mergeStickerLibrary,
  normalizeNoteScope,
  normalizeStickerEntry,
  noteScopeVisible,
  stickerForScope,
} from '../src/sticker-lib.js';
import { compressImageForSticker, sniffImage } from '../src/media-normalize.js';
const getImageDimensions = (b) => { const i = sniffImage(b); return i ? { width: i.width, height: i.height } : null; };
const mimeFromBuffer = (b) => { const i = sniffImage(b); return i ? (i.format === 'jpeg' ? 'image/jpeg' : `image/${i.format}`) : ''; };
import { createStickerCollectAndNotesRuntime } from '../src/bridge/sticker-collect-and-notes.js';
import { createBootstrapFsAndLockManager } from '../src/bridge/bootstrap-fs-and-lock.js';
import { canonicalPlatformSessionKey } from '../src/platform-key.js';
import {
  buildOwnerRecentCrossChannelDialog,
  createDesktopPetRuntime,
  DESKTOP_PET_SESSION_KEY,
  normalizeDesktopPetConfig,
  resolveOwnerChannelPersonaSignature,
} from '../src/desktop-pet.js';
import { createDesktopPetRoutes } from '../src/routes/desktop-pet.js';
import { buildWakeCrossSessionMemoryBlock } from '../src/bridge/wake-scheduler-runtime.js';

// 同一张“蓝发猫耳大木槌”合成图案的多格式/重压缩/缩放二进制夹具（零外部工具依赖）
const PNG_ORIG = Buffer.from(['iVBORw0KGgoAAAAN', 'SUhEUgAAAGAAAABg', 'CAIAAABt+uBvAAAC', 'mElEQVR4nO3cvUpD', 'MRjG8VRcvQVBKPjR', 'SQcRr0CnDu4uOjg5', 'eSVODrq4O3TSK3Bw', '0Kl+gCB4CYqzDoFw', 'SNs8PW/e5CT4/Cex', 'eBp/vulpj9Xe18+v', 'YbNb6HoBpUcgEIFA', 'i3nuZri5lOKwo6fv', 'FIdtxgkCZZog2/He', 'mtahLu9etQ4VjhME', 'IhCIQCACgQgEIhCI', 'QCACgQgEIhCIQCAC', 'gQgEIhAo6+WObNco', 'FMsKFGh/a3nyk7eP', 'n/lX4tUr5Nc+F0eD', 'yU+eXI3zr8Sr4wnq', 'D4b2g7Od0K3v41G2', 'JXl1AOS+bdmXZMbK', 'ByRwCR8nj1SOx6Aw', 'zcHptTFm5WF38qaP', '7XtjzM35YeDLUzOl', 'BZpKY0W8AkBeU73S', 'MaUCmp/GNj+QLRtT', 'EiBPJ+Diagvk8qTU', 'jZSBBDQ2MZAtHZPm', 'azGxTnzefWmdMY3i', 'BDXXJKCJnCBXc5RU', '5khngiJ1FGveu8oc', 'KQCVozO5hnijWKDS', 'dGyKRlFAZerYtIx0', 'HoNK07GprEoO5H4s', 'ZerY3NrEQyQEUnyi', 'kS3ZmmO3WMnjY4tc', 'oQSois3VLGaj8dc+', 'oNZA1Y2PTTxEnCBQ', 'u2vS6U5egtel4vqD', '4fyvY4UTVNf+ssnW', 'zC0GIhCoBVCl569m', 'gnMZJwhEIBCBQAQC', 'EQhEIBCBQAQCEQhE', 'IFALIHeJIPyWr5Jz', 'K09+ueP/RCCQEKjG', 'XSZbczugDt/QrVir', '74JbDNQaqNJzmeD8', 'ZeMEgSRA1Q2ReHxM', '/ASVbxS5QiFQjacz', '2ZrlE1TFRovZXDad', 'B+kyjVRWFQXU/LGU', 'ZqT1jvLYCSrTSPH9', '9uBPETZW12OOXkvP', 'by+zbuITRRCBQAQC', 'EQhEIBCBQAQCEQhE', 'IBCBQAQCEQhEIBCB', 'QKX8D7Ni4wSBCAQi', 'EIhAoD9GE+a4Hjnb', 'bgAAAABJRU5ErkJg', 'gg=='].join(''), 'base64');
const PNG_PAL4 = Buffer.from(['iVBORw0KGgoAAAAN', 'SUhEUgAAAGAAAABg', 'BAMAAAAQtmoLAAAA', 'FVBMVEXy9f9pjvCl', 'bjSKWCpBJgwWIE4c', 'HChYIyKrAAABD0lE', 'QVR4nO3VUQrCMAwG', 'YEF6gCC7gHiDXUDQ', 'AyiSd5+8/xGsm3NJ', 'm6SZMNCtec7H/xdd', 'u9kscc5sjnOAPZlD', 'BRUsC3z1AZ3atvWC', 'brYROFe7wVsEeHGv', 'Yw/QRwKOANG5f91F', 'AC7x2geADgA0RfHe', 'H0BZxDZAAYB98mGf', 'AFOEvg8HjVHqs09B', 'FFpEGApxAGrEGMCB', 'FkECONAiSEAClAgS', 'kAAQQSABKWikTmgC', 'IYI2SoHUiTXKgNBp', 'MmCNMiB0mgoCB9lk', 'PzY/Qj7ZIeYHhSPk', 'p65gLeAH/62Tv7jS', 'qUuXgAPYhyheZA5g', 'dxIvYyNCvL2tTuL7', 'YHVSniw1Qnnj9B9b', 'e6i1CCHg4Zp7BRX8', 'I1jZPAHZFb8C5B9k', '4AAAAABJRU5ErkJg', 'gg=='].join(''), 'base64');
const JPG_Q92 = Buffer.from(['/9j/4AAQSkZJRgAB', 'AQAAAQABAAD/2wBD', 'AAMCAgICAgMCAgID', 'AwMDBAYEBAQEBAgG', 'BgUGCQgKCgkICQkK', 'DA8MCgsOCwkJDREN', 'Dg8QEBEQCgwSExIQ', 'Ew8QEBD/2wBDAQMD', 'AwQDBAgEBAgQCwkL', 'EBAQEBAQEBAQEBAQ', 'EBAQEBAQEBAQEBAQ', 'EBAQEBAQEBAQEBAQ', 'EBAQEBAQEBAQEBAQ', 'EBD/wAARCABgAGAD', 'AREAAhEBAxEB/8QA', 'HwAAAQUBAQEBAQEA', 'AAAAAAAAAAECAwQF', 'BgcICQoL/8QAtRAA', 'AgEDAwIEAwUFBAQA', 'AAF9AQIDAAQRBRIh', 'MUEGE1FhByJxFDKB', 'kaEII0KxwRVS0fAk', 'M2JyggkKFhcYGRol', 'JicoKSo0NTY3ODk6', 'Q0RFRkdISUpTVFVW', 'V1hZWmNkZWZnaGlq', 'c3R1dnd4eXqDhIWG', 'h4iJipKTlJWWl5iZ', 'mqKjpKWmp6ipqrKz', 'tLW2t7i5usLDxMXG', 'x8jJytLT1NXW19jZ', '2uHi4+Tl5ufo6erx', '8vP09fb3+Pn6/8QA', 'HwEAAwEBAQEBAQEB', 'AQAAAAAAAAECAwQF', 'BgcICQoL/8QAtREA', 'AgECBAQDBAcFBAQA', 'AQJ3AAECAxEEBSEx', 'BhJBUQdhcRMiMoEI', 'FEKRobHBCSMzUvAV', 'YnLRChYkNOEl8RcY', 'GRomJygpKjU2Nzg5', 'OkNERUZHSElKU1RV', 'VldYWVpjZGVmZ2hp', 'anN0dXZ3eHl6goOE', 'hYaHiImKkpOUlZaX', 'mJmaoqOkpaanqKmq', 'srO0tba3uLm6wsPE', 'xcbHyMnK0tPU1dbX', '2Nna4uPk5ebn6Onq', '8vP09fb3+Pn6/9oA', 'DAMBAAIRAxEAPwD9', 'OK9AyCgAoAKAPk/4', 'v/tw+JPht8XfE3wq', '8P8AwN/4Sb/hGfsX', 'nX//AAk0dl5n2i1j', 'nX928DYxvK8Mfu54', 'zivAzDPqWXVnSqR/', 'HyT7PuevgsoqY2n7', 'SD/r7zlf+HhfxH/6', 'Nc/8veD/AORq4f8A', 'W7Dfy/i//kTr/wBX', 'K/f8v8w/4eF/Ef8A', '6Nc/8veD/wCRqP8A', 'W7Dfy/i//kQ/1cr9', '/wAv8y94Z/4KB+LN', 'W8a+FPCevfs8/wBj', 'W/ijXrHQlvf+Etiu', 'PIe5mWMP5a2wLbQS', '2MjOMZGa6cJxJRxl', 'ZUacdX5vvbsYYnI6', 'uFpupN6L+u59mV9I', 'eIFABQAUAFABQAUA', 'FAH5pfHf/k7v4u/9', 'wD/02RV+acW/73/X', 'aJ9zw5/u7/rqzn6+', 'VPoQoAq2n/JUvhH/', 'ANlG0D/0or3OHv8A', 'fo/L80eTnX+6S+f5', 'M/Vev1k/OwoAKACg', 'AoAKACgAoA/N79ov', 'wt8SrH9qP4k+INL+', 'Dvj/AF/S9Y/sb7Jf', 'aN4euLq3k8rToUfE', 'ijacMSvBOCrA4Ir4', 'TiHK8TjsVzUouy8n', '2XZPsfW5Lj6GEoWq', 'S1fmu78zz3U7/wAZ', '6Fbrd+Ivgz8RNFtn', 'cRrcaroZsoWcgkIH', 'mZVLEBjtBzhScYBr', '5qvk2Jw0eet7q21T', '/wAj3aOZ0MRLlpav', '5f5jNK1jxT4g83/h', 'GvhJ471zyNvnf2Rp', 'IvvJ3Z2+Z5Dvszhs', 'bsZ2tjODU4fKa+Kv', '7G0rb2v/AJFV8wpY', 'a3tdL97f5m14V8K/', 'FTXvip8Mmb4F/EvT', 'LbTPHGi6jd3eo+GL', 'mG3gt47ld7u+CFCg', '5JOAACSeK9zJ8nxe', 'ExcalSLtddH3XkeR', 'mWZYfE4eUIS116rs', '/M/Uyv0Y+KCgAoAK', 'ACgAoAKAPCP2h/2x', 'fhX+z6E0O6ll8UeM', 'rpzb2vhnRpY5LtZj', 'EHi+08k20bl4QCVa', 'RhKGSOQK2OzC4Gri', '5JQWn5+ndmVStGkr', 's+QPFvx3/bO+Od9d', 'IfEcXwl8J3iIYbPS', 'dv28ReY0sTGcH7QJ', 'gBFHJh7dSB/qxl1P', '2eA4SlKzrK3m9en8', 'v+eqPHxGbQjpDX0/', 'z/yPN9R+Fuo+HL26', '8e+LPH+t+LvEupyL', 'a3GoajIzNJCI1Chz', 'IzyMyiFVDF8BcDbx', 'mvlfE3J6eW5JSlGV', '37VLaytyTe3/AAT6', 'HgzGyxWYzi1Zcj/9', 'KiQwfDP/AIT2WLVL', 'DxPqWga14fniudLv', '7JsNbzFw3mcFX3L5', 'QKsrqVbnnGK8jwpy', 'yGZQxsZOzXs/Na89', '7r5dzv45xUsK8O0r', '35//AG09B8PfEr9t', 'b4MT27+EPin/AMLI', '0szvNcad4nAmkeR4', 'ynMs0nnCJdsbBY7l', 'RvP3CC+79HxvCPWi', 'lL091/dt+p8ZRzeL', '+PT8f+CfV3wA/bs+', 'Gfxk1c+CPFumXPw6', '8ap5YGja7cIkd28s', 'uyKK1mcIZZSGhPlt', 'HG5MvyLIFZh8XjMs', 'r4NtSX4Wa9V0PZpY', 'iFVXTPpWvONwoAKA', 'CgAoA+Zf20f2otc+', 'CWl6T8PPhbp8ep/E', 'jxmkq6au6KQaVbrh', 'WvJImOSSSwi3r5WY', 'pWclYmjf08sy+ePq', 'qKV/Lv8A117L7znx', 'FeNCPM2fI/w2+FFl', '4Q83xD4juf7e8Yal', 'O97qOs3ZM0xnk3eZ', '5cj5fne+5z80hYlu', 'oVf1vLcqpYCC0Tn3', '7eS7L8/wXyWKxk8R', 'LTSPb/M7+vVOQ5P4', 'lf8AICg/6+1/9Aev', 'ynxg/wCRHS/6+x/9', 'IqH2/AX/ACMp/wCB', '/wDpUSj8L/8AmJ/9', 'sf8A2evC8F/+Y7/u', 'F/7kPS8Qv+Yb/t//', 'ANtO6r9zPzY474kf', 'Czwx8StKltdUtYoN', 'RCBbXU44gZ4CuSoz', 'wXjyzZQnBySMNhhw', '43AUsdBqatLo+q/4', 'Hl+upvh8TPDyvHbs', 'e9fsTftO+N9b16X9', 'm347P5njDR7JrnRN', 'dluFJ1yzjIGxi5DT', 'TquXDqCzxxymULJE', '7Sfk2c5TPL6jurfl', '6ryf4PTyX1uExUcR', 'G6Z9lV4Z2BQAUAZv', 'iXxFo/hDw7qvizxF', 'efZNK0Syn1G+uPLe', 'TybeGMySPtQFmwqs', 'cKCTjgE1UYuclGO7', 'E3ZXZ+Vnw51W8+NH', 'xC8Y/tI+LtN8vVPE', 'eqPFpUUsQP2GzjRY', '0SORVRZdsQSDzNgY', '+Q+Tl3Ffq3DOXwoU', 'fata7L9WvVv5WaPl', '81xDnP2a9X+h6lX1', 'Z5AUAc9430q/1jSY', 'rbToPOkW4WQruVfl', 'CsM8kdyK/PvEjI8f', 'n+VU8Nl1Pnmqik1e', 'K0UZq95NLdrzPqeE', 'cywuV42dbFy5YuDV', '7N63i+ifZlTwHoeq', 'aL9u/tK18nzvK2fO', 'rZxuz90n1FeV4Y8N', 'Zpw99a/tKlyc/Jy+', '9F3tz3+Fu1rrc7uM', 's4wWa+w+pz5uXmvo', '1vy23S7M6yv1Y+IC', 'gDy7466JeWOlaf8A', 'Ffwov2XxX4IvbbVL', 'C8itRNIFimDgMpyp', 'WNsS/OrKAjcAMxrw', 's/wUMThnUtrH8V1X', '6+Wvc9DLq7p1VC+j', '/P8ArQ/S/wCC/wAU', 'tH+NXws8NfFHQovJ', 'ttfslne33O32a4Um', 'O4g3MiF/LmSSPftA', 'bZuHBFfj1ak6NR03', '0Proy5lc7WsigoA8', 'E/bv8Rax4X/ZK+Im', 'paFefZrmayttOd/L', 'R8291eQW1wmGBHzQ', 'zSLnqN2QQQCOvAxU', 'sRFP+rIzqu0GfHXw', 'k06y0v4Y+F7awh8q', 'J9Lt7ll3FsySoJZG', '5J6u7HHQZwMDAr9r', 'y6EaeEpqPZP79X+J', '8VipOVaTfc62u0wC', 'gAoAKACgAoAranp1', 'lrGm3ekajD51pfQS', 'W08e4rvjdSrLkEEZ', 'BIyCDUThGpFwls9G', 'OMnBqS3R63/wSy8R', 'axrf7M91pup3nnW2', 'geKL7TtOTy0XyLdo', 'be5ZMqAW/fXMzZbJ', '+fGcAAfiGaRUa911', 'R9xQd4H2DXnG4UAe', 'G/tweE9R8afso/Ef', 'R9LmtoprfS01ZmuG', 'ZVMNjPFeSqCoJ3GO', '3cKMYLFQSoyR1YKa', 'hiIt+n36GdVXgz4t', '+Dmr22t/C7wxeWqS', 'okenRWhEgAO+AeS5', '4J4LRsR7EZAPFfte', 'W1FVwlOS7W+7T9D4', 'rFRcK0k+/wCep2Nd', 'xgFABQAUAFABQBS1', 'zV7bQNF1DXrxJXt9', 'NtZbuVYgC7JGhZgo', 'JAJwDjJH1rOrUVGn', 'KpLZJv7ioRc5KK6n', 's/8AwS98J6j4c/Zg', 'XWL6a2eHxT4hv9Ws', '1iZi0cKCKzKyAgAN', '5lnKcAsNrIc5JA/E', 'czmpV7Lokv1/U+4o', 'K0D65rzjYKAK2pab', 'p2s6ddaPrGn219YX', '0D211a3MSywzwupV', '43RgVZWUkFSCCCQa', 'abi7oW5+Vei+E5f2', 'cvjZ4s/Zz1lLn7JN', 'etq/he9lidjfWUke', '5S8uxFdhFGqsyIEE', 'sNwoY4UH9Q4WzKFW', 'n7GW71XrbVfhdf8A', 'DHzWbYZp+0XT+kel', 'V9keKFABQAUAFABQ', 'B5b8YP7W+IGq6B+z', '34LtftXiXxve20eH', 'glaK1tRLuM7tGCyq', 'rRF3YK+2KKViBhSf', 'm+I8fDDYd0Xu9X6L', '9W1p/wAMenlmHlUq', 'e06L8/8Ahj9Qvhz4', 'B8O/CzwJoXw78J23', 'k6VoFlHZW+UjV5do', '+aWTy1VWlkbdI7BR', 'ud2bGTX5HUqSqzc5', 'bs+rilFWR0dQUFAH', 'xP8AtFf8FJv+FBfG', 'TxB8Jf8AhTH9u/2F', '9k/4mH/CRfZfO8+1', 'hn/1X2V9uPO2/eOd', 'ueM4AOx8k/tSftx+', 'Hv2mvD2j29x8Gr3w', '14j8NXTXWia3a+K2', 'lNqZGj85Gh+yoHDC', 'KMghldHjQhsb0fsw', 'eMng588P8tttTKrR', 'VVWZy2iftiarZ6Vb', 'WuueC4tSvok2TXcd', '/wDZxMR0byxEwUkY', 'zg4zkgAYA+ypcdTj', 'BKpRu+/Na/y5Txp5', 'FFybjOy9P+CXv+Gz', 'f+qb/wDlY/8AtFX/', 'AK9/9Q//AJP/APak', '/wBg/wDTz8P+CH/D', 'Zv8A1Tf/AMrH/wBo', 'o/17/wCof/yf/wC1', 'D+wf+nn4f8EP+Gzf', '+qb/APlY/wDtFH+v', 'f/UP/wCT/wD2of2D', '/wBPPw/4If8ADZv/', 'AFTf/wArH/2ij/Xv', '/qH/APJ//tQ/sH/p', '5+H/AASK5/bLuXtp', 'Vs/h5FFcFGETy6oZ', 'ER8fKWURKWAOMgMM', '+o60pcduz5aGv+L/', 'AO1GshV9an4f8Em/', 'Zl/bF0v9n/xP4h+I', 'evfDC98a+MvEKG0f', 'VZvEn2KKCyJjcwpA', 'ts4yXjQli2Ascaoq', 'ANv+QzDMquYS5qnr', '8/62R7FDDRoLlifV', 'nw0/4Kr/APCxPiP4', 'V+H/APwof+z/APhJ', 'tbsdH+1/8JR5v2f7', 'TOkXmbPsi79u/O3c', 'M4xkda843sfflAgo', 'A/E//gor/wAnkfEH', '/uE/+mq0oKR830AF', 'ABQAUAFABQAUAFAH', 'pH7NP/Jxvwq/7HbQ', '/wD0vhoBn78UEhQB', '8u/Gj/gnh8Ffjp8S', '9Y+Kni3xP42tNW1v', '7P8AaIdOvbSO3Xyb', 'eOBdiyWzsMrEpOWP', 'JPQcAC5xP/DpX9nL', '/odfiR/4MrD/AOQ6', 'B3D/AIdK/s5f9Dr8', 'SP8AwZWH/wAh0BcP', '+HSv7OX/AEOvxI/8', 'GVh/8h0BcP8Ah0r+', 'zl/0OvxI/wDBlYf/', 'ACHQFw/4dK/s5f8A', 'Q6/Ej/wZWH/yHQFw', '/wCHSv7OX/Q6/Ej/', 'AMGVh/8AIdAXD/h0', 'r+zl/wBDr8SP/BlY', 'f/IdAXD/AIdK/s5f', '9Dr8SP8AwZWH/wAh', '0Bc2/A//AATD+Ang', 'Dxr4f8d6P4u8fzX/', 'AIc1S01e1jub+yaF', '5reVZUWQLaqxUsgB', 'AYHGcEdaAufXtAj/', '2Q=='].join(''), 'base64');
const JPG_RESIZED_Q52 = Buffer.from(['/9j/4AAQSkZJRgAB', 'AQAAAQABAAD/2wBD', 'AA8LDA0MCg8NDA0R', 'EA8SFyYZFxUVFy8i', 'JBwmODE7OjcxNjU9', 'RVhLPUFUQjU2TWlO', 'VFteY2RjPEpsdGxg', 'c1hhY1//2wBDARAR', 'ERcUFy0ZGS1fPzY/', 'X19fX19fX19fX19f', 'X19fX19fX19fX19f', 'X19fX19fX19fX19f', 'X19fX19fX19fX19f', 'X1//wAARCABAAEAD', 'ASIAAhEBAxEB/8QA', 'HwAAAQUBAQEBAQEA', 'AAAAAAAAAAECAwQF', 'BgcICQoL/8QAtRAA', 'AgEDAwIEAwUFBAQA', 'AAF9AQIDAAQRBRIh', 'MUEGE1FhByJxFDKB', 'kaEII0KxwRVS0fAk', 'M2JyggkKFhcYGRol', 'JicoKSo0NTY3ODk6', 'Q0RFRkdISUpTVFVW', 'V1hZWmNkZWZnaGlq', 'c3R1dnd4eXqDhIWG', 'h4iJipKTlJWWl5iZ', 'mqKjpKWmp6ipqrKz', 'tLW2t7i5usLDxMXG', 'x8jJytLT1NXW19jZ', '2uHi4+Tl5ufo6erx', '8vP09fb3+Pn6/8QA', 'HwEAAwEBAQEBAQEB', 'AQAAAAAAAAECAwQF', 'BgcICQoL/8QAtREA', 'AgECBAQDBAcFBAQA', 'AQJ3AAECAxEEBSEx', 'BhJBUQdhcRMiMoEI', 'FEKRobHBCSMzUvAV', 'YnLRChYkNOEl8RcY', 'GRomJygpKjU2Nzg5', 'OkNERUZHSElKU1RV', 'VldYWVpjZGVmZ2hp', 'anN0dXZ3eHl6goOE', 'hYaHiImKkpOUlZaX', 'mJmaoqOkpaanqKmq', 'srO0tba3uLm6wsPE', 'xcbHyMnK0tPU1dbX', '2Nna4uPk5ebn6Onq', '8vP09fb3+Pn6/90A', 'BAAC/9oADAMBAAIR', 'AxEAPwDvqKKKsRU1', 'W4ktNMubmHHmRxll', 'yMjNcuNd1fH+ut/+', '/P8A9euj11WfRL1U', 'UsxiIAAyTXFFyi5e', 'KZR6tEw/pXNXlJNc', 'pvSjF7n/0Lf9u6v/', 'AM9rf/vz/wDXro9D', 'u5r7S4ri42mRiwO0', 'YHDEf0rilk38pFMw', '/wBmNj/Suv8ADKOm', 'iQK6MjbnOGGD949q', 'xoSm37xtVjFLQ1qK', 'KK6TA//R76myyJDG', '0srhEQZZicACnVyf', 'iW7N5fppaN+5iAkn', '/wBo9l/rWsIuTsiW', '7K4281+9vyyaZ/o1', 't0891yzf7o7Csm4t', 'jtM01xPPKO8jk8nr', 'xV0AAAAYA7VHcKWh', 'YKMmu2dGMaUrLWzM', 'oTbmj//Sr29sHHnJ', 'NNDJ03RuVrVtNb1D', 'TsC9JvbYdXAxIo/r', 'VO1VkiwwIOe9TV6N', 'KjGVKKa1sYVJtTdj', 'sra4huoEnt5BJG4y', 'rCpa47Qbr+ztVFmT', 'i2vMlB2WT/69djXJ', 'ODhKzNU7q5//0++r', 'hHJfWNUZjlvtBXJ9', 'AOBXd1xut25sdeaY', '8Q3qgg44DjjH4iur', 'DtKepnUXukVFFFek', 'cx//1J6KKK9w4itd', 'EpNZOpwy3MeCO3Ne', 'gVxGn251DXLeJeYr', 'U+dKccZ/hFdvXnYh', 'pzOimtD/1ey1e5ks', '9KurqHHmRRll3DIz', 'XmuoeKdR1G1Nvcrb', 'lCQQQhBBHcHNel6p', 'atfaZc2iMFaaMqC3', 'QZrh/wDhAb7/AJ/L', 'f8m/wqxGEuuXqqFy', 'hwMZK8ml/t29/wCm', 'f/fNbn/CA33/AD+W', '/wCTf4Uf8IDff8/l', 'v+Tf4Vp7Wfcnlj2P', '/9bnv7dvf+mf/fNB', '129II/dj/gNbn/CA', '33/P5b/k3+FH/CA3', '3/P5b/k3+Fb+1n3I', '5Y9jK03xNqGmQtFb', 'LB87bmZ0JZj7nNei', '+Hr6bUtGgu7jb5sm', '7O0YHBIrj/8AhAb7', '/n8t/wAm/wAK7PQr', 'CTS9Jgs5XV3jzll6', 'HJJ/rWe5R//Z'].join(''), 'base64');
const JPG_PROG_Q58 = Buffer.from(['/9j/4AAQSkZJRgAB', 'AQAAAQABAAD/2wBD', 'AA0JCgwKCA0MCwwP', 'Dg0QFCIWFBISFCkd', 'HxgiMSszMjArLy42', 'PE1CNjlJOi4vQ1xE', 'SVBSV1dXNEFfZl5U', 'ZU1VV1P/2wBDAQ4P', 'DxQSFCcWFidTNy83', 'U1NTU1NTU1NTU1NT', 'U1NTU1NTU1NTU1NT', 'U1NTU1NTU1NTU1NT', 'U1NTU1NTU1NTU1NT', 'U1P/wgARCABIAEgD', 'ASIAAhEBAxEB/8QA', 'GgABAAMBAQEAAAAA', 'AAAAAAAAAAQFBgIB', 'A//EABgBAAMBAQAA', 'AAAAAAAAAAAAAAAB', 'AgME/9oADAMBAAIQ', 'AxAAAAHSBpTXObi/', 'v7E8y01A6MAAR2KJ', '9d4g/fmTndtKzVyK', 'YM2or2gteDrx47Ex', 'zL0Q5NVZPxDLnrP9', 'bxfKEK9lZb6xW7RW', 'VSM6AAAD0C9Af//E', 'ACMQAAEDAwUAAwEA', 'AAAAAAAAAAEAAgME', 'EBMREhUgIRQyM0H/', '2gAIAQEAAQUCu+pl', 'EvypkKqXXtJ+6/vW', 'WZkIe8yu2+tJjUM7', 'Juk8ohiAJcj+ic32', 'mmzR2qzuqrbRraA7', 'Ky1R5W9We1lq2IuY', '0hwuToKKPWz/AKZ5', 'kHOCyPWR6yPRc4rP', 'KqYk0zhq3jCuMK4w', 'rjCuMK4wrjComY4v', '/8QAHBEAAgIDAQEA', 'AAAAAAAAAAAAAAEC', 'ERASIDFR/9oACAED', 'AQE/ASCtjiuHL4Tb', 'VCd4fmLI+50NBRrv', '/8QAHxEAAgEDBQEA', 'AAAAAAAAAAAAAQIA', 'AxASERMgMTJR/9oA', 'CAECAQE/AY50EDnX', 'gtL7KSA5R0xsnqwA', 'HUqeb7s3RHqZc//E', 'ACsQAAECBAQFAwUA', 'AAAAAAAAAAEAAgMR', 'IZEQEiAzIjEyYXFR', 'coFBQ5Khsf/aAAgB', 'AQAGPwLF7W5JAyqv', 't2Qnk5y5a4vuwb7h', 'qm8/CJbAhju8VUqT', '8IEwIT/AkVwmvoee', 'guPwFniVef1oDmnK', '8cipmjhRwxaz6ME8', 'Z4j0eMT3ZTVC7TOI', 'iNHEz+KY0TKMZw6u', 'nxg7wt1/5KhK6jdd', 'Ruuo3VSSt191DJqc', 'qIW6LLdFluiy3RZb', 'ost0WW6LJrOeUSX/', 'xAAjEAABAgQHAQEA', 'AAAAAAAAAAABABEQ', 'ITHwIEFRYXGx0YGR', '/9oACAEBAAE/IYjA', 'kZhftWi9TPBpEmLM', '847XYJxqFf74pVL0', 'CZPxPBXUEpXOZrfi', 'NMQa/YQYuAaygwTA', 'jTUKPja7oIdkDmog', 'FSEdbAxK9VsbmJJq', 'RKO9ERuIg6OV+MQs', 'xqOGi4Kn85kFncHA', 'AhGAzRibDJsgNjCr', 'ukGh2k6MnqxwGMYK', 'wTcoB9KIoSASTmsi', 'HBCvPqvPqvPqvPqv', 'PqvPqtPqnNIO1X//', '2gAMAwEAAgADAAAA', 'EAwICwwVvDA1v/8A', '8N9rO89//wDj/wD/', 'xAAbEQACAgMBAAAA', 'AAAAAAAAAAAAARAR', 'IDFRIf/aAAgBAwEB', 'PxARQxNPzBoWU5O3', 'Q2e3I1ZbpbpuZ//E', 'ABsRAQEBAAMBAQAA', 'AAAAAAAAAAERABAg', 'YTFB/9oACAECAQE/', 'EM1DJBegS6mE+ORe', 'cEReKkS4FcCjTB/T', 'eWgh3//EACUQAQAB', 'AwMEAgMBAAAAAAAA', 'AAERACExEEHxIFFh', 'cZGhscHwgf/aAAgB', 'AQABPxDTai8XSJWG', '8eVeCmC7RoWALf6p', 'y9LikEqF29HIUoxp', '7PGnL76TMpYSX4/h', 'U9zztLmDDSgJziAS', '+keKOkkgwj4Tj1Fb', 'aQ/4G/s6D2gsMvgo', 'z9yosNg2jT8f9aSN', 'HuA9nuVbhBAj0Ts5', '1nUwJbEPm3xrKQ3T', 'nUgIeQyUj8b6rbJ7', 'iV/XU16vqrE/OpBG', 'sd4rP2UZgUifjoDA', 'aVbVAsITkd/a/R50', 'RAgcTZlUg2j+JrIn', 'TJJe9cmrk1cmrePk', 'KlAACFgLX3ShxylU', 'ZWoXcs7SRQAGM76c', 'npyenJ6cnpyenN6I', '0UoSLDMV/9k='].join(''), 'base64');
const GIF_ANIM = Buffer.from(['R0lGODdhYABgAIIA', 'APL1/2mO8KVuNIpY', 'KkEmDBYgThwcKAAA', 'ACwAAAAAYABgAEAI', '/wABCBxIsKDBgwgT', 'KlzIsKHDhwoJEBBA', 'saLFixgtSoTIsSNE', 'iRlDihSw0aPJkw4L', 'qBzAsuUAlQVQyjwJ', 'U2WAmzhz6nTZUqfP', 'nDVjzuRY86dRozxZ', 'Hl0KFObQgzCZSp1K', 'lanTpwCiVt3KlerV', 'p0W7ih0boCZWqDbJ', 'qv359amBt3Djyp1L', 't67du3jxeszLt6/f', 'v3TPPpRIuLDhw4hL', 'Cl5sEOTIxxUVM54M', 'wDHkx5IpYw2admdS', 'tpw1E9XaNemAsWZF', 'k15rei3OtkNXu569', 'FDZK2bRz67Q9E7fu', 'tbz3Ah5OvPhb4caT', 'K7crurnz59CjR5x4', 'GTMB6U8tVw+ZGbtJ', '7dsxdv/33hF8eI3X', 'yaNMTNg0+/HqIXKu', 'aXp+8PgIg0ptbTU1', '/qy+McXfVv5BFyBV', 'A4p132adqZUgWQvS', 'dOBvEEY4WgEUZniT', 'hQ9NqGGFQsXW4Ie0', 'cdjhiCSqZaJ8KKbY', '1YodheViVQVqJuOM', 'oKm02HI89nhcRz4G', 'mRxyQhbpF5FGJnnX', 'f0w26eSTUJ713pSJ', 'RdmQeedRBJ+VBGGZ', '5ZZcCuTleWCGOWZ4', 'ZXJ55nZpWrlmdW1G', '+eZlcUJJ5Z2FhXmS', 'aXr2xll9ofWpkH1p', '8UdoiHrOd9SDTQUV', 'pX5TMWqUo//dGOln', 'BMIomKUIYspVjc1x', 'WpWkXmkqIYYOeoqa', 'jqq1yBWpmSKIupiH', 'nfI0m6kpuVqaqiqy', 'ehatOPYnq5+oBrvq', 'sLfpamypyJoE7LJH', '4ZqfstAKy2Cx1X7q', 'K7HZKrgtt93S+C24', '4U4l7aDUllvWuGCl', '2+25DT27LLy5Yqvu', 'us3OKi+JoLbqrob9', 'zqTkwEsCSfDBciGJ', 'MMEKL6xkww4bCXHE', 'Qk5MsY+CZqzxxk4G', 'BAA7'].join(''), 'base64');
const JPG_OTHER = Buffer.from(['/9j/4AAQSkZJRgAB', 'AQAAAQABAAD/2wBD', 'AAYEBQYFBAYGBQYH', 'BwYIChAKCgkJChQO', 'DwwQFxQYGBcUFhYa', 'HSUfGhsjHBYWICwg', 'IyYnKSopGR8tMC0o', 'MCUoKSj/2wBDAQcH', 'BwoIChMKChMoGhYa', 'KCgoKCgoKCgoKCgo', 'KCgoKCgoKCgoKCgo', 'KCgoKCgoKCgoKCgo', 'KCgoKCgoKCgoKCgo', 'KCj/wAARCABgAGAD', 'ASIAAhEBAxEB/8QA', 'HwAAAQUBAQEBAQEA', 'AAAAAAAAAAECAwQF', 'BgcICQoL/8QAtRAA', 'AgEDAwIEAwUFBAQA', 'AAF9AQIDAAQRBRIh', 'MUEGE1FhByJxFDKB', 'kaEII0KxwRVS0fAk', 'M2JyggkKFhcYGRol', 'JicoKSo0NTY3ODk6', 'Q0RFRkdISUpTVFVW', 'V1hZWmNkZWZnaGlq', 'c3R1dnd4eXqDhIWG', 'h4iJipKTlJWWl5iZ', 'mqKjpKWmp6ipqrKz', 'tLW2t7i5usLDxMXG', 'x8jJytLT1NXW19jZ', '2uHi4+Tl5ufo6erx', '8vP09fb3+Pn6/8QA', 'HwEAAwEBAQEBAQEB', 'AQAAAAAAAAECAwQF', 'BgcICQoL/8QAtREA', 'AgECBAQDBAcFBAQA', 'AQJ3AAECAxEEBSEx', 'BhJBUQdhcRMiMoEI', 'FEKRobHBCSMzUvAV', 'YnLRChYkNOEl8RcY', 'GRomJygpKjU2Nzg5', 'OkNERUZHSElKU1RV', 'VldYWVpjZGVmZ2hp', 'anN0dXZ3eHl6goOE', 'hYaHiImKkpOUlZaX', 'mJmaoqOkpaanqKmq', 'srO0tba3uLm6wsPE', 'xcbHyMnK0tPU1dbX', '2Nna4uPk5ebn6Onq', '8vP09fb3+Pn6/9oA', 'DAMBAAIRAxEAPwD5', '7qxYWVzqFwILKCSa', 'U/woM4GcZPoORyeK', 'NOs5dQvoLS3GZZnC', 'jg4Hucdh1PsK9x0j', 'TbbSbFLWyTbGvJJ+', '857sT3P+elTXrqkv', 'M9XKcplmEm27RX9W', 'R5HceEtdt4WlfT5C', 'q9RG6u34BSSawq+h', 'a4n4j6DHcWLapbRY', 'uocedt/jTpkgDkjj', 'n0znoKxo4tylyzR6', 'WY8OxoUnVw8m7bp/', 'pax5hRRXQ+AfDcvi', 'vxVZaWgcQu2+4kXP', '7uJeWOcEA44BIxuK', 'jvXVVqRpQdSb0Wp8', 'tGLk0kc9RXb/ABd8', 'IL4R8VPDZxuul3S+', 'daliW2joybiOSp7Z', 'J2lcnJriKmhXhiKc', 'asNmOcHCTi+gUUUV', 'sSFFFFAG74Gmjt/F', 'envK21S7IDjPLKVA', '/MivaK+eq9P8M+Ob', 'a4hit9YbyLr7vnY/', 'dv0AJx90889uM5HS', 'uHF0ZSanE+q4dzGl', 'QjLD1Xa7un+FvwO2', 'rK8VTR2/hvUnlbap', 't3QHGeWG0D8yKLjx', 'Fo9vC0r6laFV6iOQ', 'O34Bck15v4z8UnXW', 'jgto2isYyHAcDe7Y', 'xk+mMkAD6/Tmo0ZT', 'ktND3M0zShh6EkpJ', 'ya0X9dDl6+k/2fPC', 'v9leHJNbu4tt7qX+', 'q3LhkgHTqARuOW4J', 'BAQ14b4B8Ny+K/FV', 'lpaBxC7b7iRc/u4l', '5Y5wQDjgEjG4qO9f', 'Y1vDFbwRwW8aRQxq', 'ESNFCqigYAAHAAHa', 'vM4mx3JTWFi9Zav0', '6fe/yPisvo3k6j6H', 'EfGTwr/wk/g6f7NF', 'v1Kxzc221cs2B88Y', 'wCTuXooxlgmelfJ9', 'fddfJ/xk8K/8Ix4x', 'n+zRbNNvs3NttXCr', 'k/PGMAAbW6KM4Upn', 'rWPDGO3wsn5r9V+v', '3l5hR2qL5nCUUUV9', 'geWFFFFABRRRQAUU', 'V0PgHw3L4r8VWWlo', 'HELtvuJFz+7iXljn', 'BAOOASMbio71nVqR', 'pQdSb0Wo4xcmkj3L', '9nzwr/ZXhyTW7uLb', 'e6l/qty4ZIB06gEb', 'jluCQQENesVHbwxW', '8EcFvGkUMahEjRQq', 'ooGAABwAB2qSvyzG', 'YmWLrSrS6/l0Po6V', 'NU4KKCuE+MnhX/hJ', '/B0/2aLfqVjm5ttq', '5ZsD54xgEncvRRjL', 'BM9K7uiow9eWHqxq', 'w3THOCnFxfU+FKK7', 'v4yeFf8AhGPGM/2a', 'LZpt9m5ttq4Vcn54', 'xgADa3RRnClM9a4S', 'v1TD144ilGrDZo+c', 'nBwk4voFFFFbEhRR', 'RQAV9PfAjwlFonhW', 'LVbmFP7T1JfN8wgF', 'kgOCiA5IwQA5xg/M', 'AfuivDfhf4Y/4Svx', 'jZ2Mq5so/wDSLrn/', 'AJZKRkdQfmJVcjkb', 's9q+v6+S4mx3LFYW', 'D31fp0X6/cell9G7', 'dR/IKKKK+MPWCiii', 'gDj/AIpeEovFvhW5', 't0hRtTgUy2UhA3Bx', 'yUBJAAcDacnHIP8A', 'CK+RK+66+Xfjx4Y/', 'sLxi19AuLLVd1wvP', 'SXI80cknqQ2eB8+B', '0r63hnHWk8JN76r9', 'V+v3nmZhRulUXzPN', 'qKKK+zPKCiius+F/', 'hj/hK/GNnYyrmyj/', 'ANIuuf8AlkpGR1B+', 'YlVyORuz2rKtVjRp', 'yqT2SuOEXOSiup7r', '8B/DH9heDlvp1xe6', 'rtuG56RYPlDgkdCW', 'zwfnwelelUUV+V4r', 'ESxNaVae7f8AS+R9', 'HTgqcVFdAooorA0C', 'iiigArk/ih4Y/wCE', 'r8HXljEub2P/AEi1', '5/5aqDgdQPmBZcng', 'bs9q6yitKNWVGpGp', 'DdO5M4qcXF9T4Uor', '0n48eGP7C8YtfQLi', 'y1XdcLz0lyPNHJJ6', 'kNngfPgdK82r9Uwu', 'IjiaMa0Nmv6XyPnK', 'kHTk4voFfUPwH8Mf', '2F4OW+nXF7qu24bn', 'pFg+UOCR0JbPB+fB', '6V8vVu/8Jj4m/wCh', 'j1n/AMDpf/iq481w', 'VXG0VRpyUVfX/I1w', '1WNGXNJXPs6ivjH/', 'AITHxN/0Mes/+B0v', '/wAVR/wmPib/AKGP', 'Wf8AwOl/+Kr53/VW', 'r/z8X3M7v7Rj/KfZ', '1FfGP/CY+Jv+hj1n', '/wADpf8A4qj/AITH', 'xN/0Mes/+B0v/wAV', 'R/qrV/5+L7mH9ox/', 'lPs6ivjH/hMfE3/Q', 'x6z/AOB0v/xVH/CY', '+Jv+hj1n/wADpf8A', '4qj/AFVq/wDPxfcw', '/tGP8p9nUV8Y/wDC', 'Y+Jv+hj1n/wOl/8A', 'iqP+Ex8Tf9DHrP8A', '4HS//FUf6q1f+fi+', '5h/aMf5T6i+KHhj/', 'AISvwdeWMS5vY/8A', 'SLXn/lqoOB1A+YFl', 'yeBuz2r5Ard/4THx', 'N/0Mes/+B0v/AMVW', 'NcTS3E8k9xI8s0jF', '3kdizOxOSSTyST3r', '38owFXAQlSnJSW68', 'u5xYmtGs1JKzP//Z'].join(''), 'base64');

async function invokeRoute(handler, { method = 'POST', urlPath = '/', body = null, headers = {} } = {}) {
  const raw = body == null ? '' : JSON.stringify(body);
  const req = Readable.from(raw ? [Buffer.from(raw, 'utf8')] : []);
  req.method = method;
  req.url = urlPath;
  req.headers = { 'content-type': 'application/json', ...headers };
  req.socket = { remoteAddress: '127.0.0.1' };
  let statusCode = 200;
  let respBody = null;
  const res = new http.ServerResponse({ method });
  const helpers = {
    readBody: async () => (body || {}),
    sendJson: (payload, code = 200) => {
      statusCode = code;
      respBody = payload;
    },
  };
  await handler(req, res, new URL(`http://127.0.0.1${urlPath}`), helpers);
  return { statusCode, body: respBody };
}

test('Bug 1A: 零 FFmpeg 环境下 PNG / PLTE 调色板 PNG / Baseline JPEG / 缩放重压 JPEG / Progressive JPEG / GIF 均实现像素级一致 dHash', async () => {
  const ref = computeImageDHashDetailed(PNG_ORIG);
  assert.equal(ref.pixelDecoded, true, 'PNG 必须走像素级解码');
  assert.match(ref.hash, /^[0-9a-f]{16}$/);

  const variants = [
    ['4-bit 调色板 PNG', PNG_PAL4],
    ['Baseline JPEG Q92 4:4:4', JPG_Q92],
    ['缩放重压缩 JPEG Q52 4:2:0 + DRI', JPG_RESIZED_Q52],
    ['Progressive JPEG Q58', JPG_PROG_Q58],
    ['GIF89a 首帧 LZW', GIF_ANIM],
  ];
  for (const [label, buf] of variants) {
    const syncInfo = computeImageDHashDetailed(buf);
    const asyncInfo = await computeImageDHashDetailedAsync(buf);
    assert.equal(syncInfo.pixelDecoded, true, `${label} 在无 FFmpeg 时也必须像素级解码而非回退字节分桶`);
    assert.equal(syncInfo.hash, asyncInfo.hash, `${label} 同步与异步 dHash 必须一致`);
    const dist = hammingDistanceHex(ref.hash, syncInfo.hash);
    assert.ok(dist <= 3, `${label} 与原图 dHash 汉明距离必须 <= 3（实际=${dist}）`);
  }

  const otherHash = computeImageDHash(JPG_OTHER);
  assert.ok(hammingDistanceHex(ref.hash, otherHash) >= 15, '无关图片 dHash 汉明距离必须显著大于去重阈值');
});

test('Bug 1B: collectStickerV2 在调用 add_custom_face 上传前执行前置查重与旧库存惰性重算，并严格维持跨群隐私隔离', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-collect-dedup-'));
  try {
    let entries = [
      // 模拟历史已同步的 QQ 收藏表情（当初无 FFmpeg 留下失真字节分桶 dhash，无 dhashVer: 2）
      normalizeStickerEntry({
        id: 'qq_legacy_hammer_01',
        resId: 'qq_legacy_hammer_01',
        url: 'https://gchat.qpic.cn/gchatpic_new/0/0-0-HAMMER01/0',
        md5: '11111111111111111111111111111111',
        dhash: 'ffffffffffffffff',
        desc: '蓝发猫耳被大锤敲扁飙泪喊老吴',
        source: 'qq',
        pack: 'qq',
        noteScope: 'global',
      }),
    ];

    let addCustomFaceCalls = 0;
    const convStates = new Map([
      ['qq:private:359179515', {
        recentMessages: [
          {
            seq: 101,
            messageId: 'msg-101',
            isSelf: false,
            media: [{ kind: 'image', buffer: JPG_RESIZED_Q52 }],
          },
          {
            seq: 102,
            messageId: 'msg-102',
            isSelf: false,
            media: [{ kind: 'image', buffer: JPG_OTHER }],
          },
        ],
      }],
      ['qq:group:1001', {
        recentMessages: [
          { seq: 201, messageId: 'g1-201', isSelf: false, media: [{ kind: 'image', buffer: JPG_OTHER }] },
          { seq: 202, messageId: 'g1-202', isSelf: false, media: [{ kind: 'image', buffer: JPG_PROG_Q58 }] },
        ],
      }],
      ['qq:group:2002', {
        recentMessages: [
          { seq: 301, messageId: 'g2-301', isSelf: false, media: [{ kind: 'image', buffer: JPG_OTHER }] },
        ],
      }],
    ]);

    const runtime = createStickerCollectAndNotesRuntime({
      USER_STICKERS_DIR: path.join(tmpDir, 'user-stickers'),
      MAX_MEDIA_PIXELS: 25_000_000,
      MEDIA_FETCH_ALLOW_PORTS: [],
      getCfg: () => ({
        onebot: { httpUrl: 'http://127.0.0.1:3000' },
        socialV2: { sticker: { collect: { shareAcrossGroups: false, maxRemarkChars: 20 } } },
      }),
      getBot: () => ({
        isConnected: true,
        async request(action) {
          if (action === 'add_custom_face') {
            addCustomFaceCalls += 1;
            return { status: 'ok', retcode: 0, data: { emoji_id: `new_qq_emoji_${addCustomFaceCalls}` } };
          }
          return { status: 'ok', retcode: 0 };
        },
      }),
      getStickerEntries: () => entries,
      setStickerEntries: (next) => { entries = Array.isArray(next) ? next : []; },
      findSticker,
      getVisibleStickerEntries: (list, k) => filterStickerEntries(list, { currentKey: k }),
      applyStickerNote,
      normalizeStickerEntry,
      normalizeNoteScope,
      getStickerPrivacyScope,
      noteScopeVisible,
      stickerForScope,
      importStickerBatch,
      importStickerBatchAsync,
      mergeLocalStickersIntoLibrary: (list) => list,
      syncStickerLibrary: async () => ({ entries }),
      saveStickerStoreSafe: () => {},
      canonicalV2Key: (k) => canonicalPlatformSessionKey(k),
      captureSendGuard: () => () => {},
      getSocialV2State: (k) => convStates.get(k),
      safeFetchBuffer: async () => ({ buffer: JPG_Q92 }),
      mimeFromBuffer,
      getImageDimensions,
      fetchOneBotImage: async (media) => ({ buffer: media.buffer }),
      fetchFaceMedia: async (media) => ({ buffer: media.buffer }),
      compressImageForSticker,
      readStickerImageBuffer: async (entry) => {
        if (entry.id === 'qq_legacy_hammer_01') return { buffer: JPG_Q92 };
        return null;
      },
      shouldForkScopedSticker: (existingScope, key) => existingScope === 'global' || !noteScopeVisible(existingScope, key),
      log: () => {},
    });

    // 1) 私聊收到经过转发缩放+重压的同款木槌 JPG（MD5 完全不同，旧库存 dhash 还是旧版失真值）
    //    -> 惰性重算旧库存为像素级 dhashVer=2 并前置命中，0 次 add_custom_face 调用！
    const dupHit = await runtime.collectStickerV2('qq:private:359179515', {
      messageId: 'msg-101',
      remark: 'Gemi奈被大木槌砸扁大喊老吴',
    });
    assert.equal(addCustomFaceCalls, 0, '命中已有相似收藏时严禁再调 add_custom_face 往 QQ 收藏夹塞重复图');
    assert.equal(dupHit.deduplicated, true);
    assert.equal(dupHit.via, 'dedup_existing');
    assert.equal(dupHit.emojiId, 'qq_legacy_hammer_01');
    assert.equal(findSticker(entries, 'qq_legacy_hammer_01')?.dhashVer, 2, '惰性回填后应持久化升级为 dhashVer=2');

    // 2) 私聊收到全新表情 JPG_OTHER -> 正常上传 1 次并写入 dhashVer=2
    const freshHit = await runtime.collectStickerV2('qq:private:359179515', {
      messageId: 'msg-102',
      remark: '全新黄三角',
    });
    assert.equal(addCustomFaceCalls, 1);
    assert.equal(freshHit.deduplicated, undefined);
    assert.equal(freshHit.emojiId, 'new_qq_emoji_1');
    assert.equal(findSticker(entries, 'new_qq_emoji_1')?.dhashVer, 2);

    // 3) 群聊隐私隔离校验：群 1001 私有收藏的图在同群二次收藏时被前置拦截，但不会阻断或泄露给群 2002
    const g1First = await runtime.collectStickerV2('qq:group:1001', { messageId: 'g1-201', remark: '群1私藏' });
    assert.equal(addCustomFaceCalls, 2);
    assert.equal(g1First.emojiId, 'new_qq_emoji_2');

    const g1SecondSame = await runtime.collectStickerV2('qq:group:1001', { messageId: 'g1-201', remark: '群1再偷同图' });
    assert.equal(addCustomFaceCalls, 2, '同群重复偷同一张图必须前置拦截');
    assert.equal(g1SecondSame.deduplicated, true);
    assert.equal(g1SecondSame.emojiId, 'new_qq_emoji_2');

    const g2Isolated = await runtime.collectStickerV2('qq:group:2002', { messageId: 'g2-301', remark: '群2独立收藏' });
    assert.equal(addCustomFaceCalls, 3, '跨群未开启共享时，群 2002 不得感知或复用群 1001 的私有收藏');
    assert.equal(g2Isolated.emojiId, 'new_qq_emoji_3');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

test('Bug 2: 桌宠默认自动继承主人私聊独立角色卡，且当两端人设不一致时物理阻断跨端台词“你：…”注入与气泡串台', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-pet-persona-'));
  try {
    const rolesDir = path.join(tmpDir, 'roles');
    const stateDir = path.join(tmpDir, 'state');
    fs.mkdirSync(rolesDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    const sisterCard = '# 温柔姐姐\n你是成熟温柔的邻家姐姐，自称“姐姐”，称呼用户为“弟弟”，说话沉稳宠溺，绝不带喵或大号猫猫。';
    fs.writeFileSync(path.join(rolesDir, '温柔姐姐.md'), sisterCard, 'utf8');

    let petCfg = normalizeDesktopPetConfig({ syncMemoryWithChat: true, followOwnerPrivateRole: true });
    let maskOnQqOwner = false;

    const fsMgr = createBootstrapFsAndLockManager({
      ROOT: tmpDir,
      CODE_ROOT: tmpDir,
      PLUGIN_VERSION: '4.5.6',
      STATE_DIR: stateDir,
      STATE_FILE: path.join(stateDir, 'state.json'),
      ROLE_STATE_FILE: path.join(stateDir, 'current-role.json'),
      ACTIVITY_LOG: path.join(stateDir, 'activity.log'),
      BRIDGE_LOG: path.join(stateDir, 'bridge.log'),
      getRolesDir: () => rolesDir,
      canonicalV2Key: (k) => canonicalPlatformSessionKey(k),
      getOwnerRoleFallbackContext: () => ({
        syncMemoryWithChat: petCfg.syncMemoryWithChat !== false,
        followOwnerPrivateRole: petCfg.followOwnerPrivateRole !== false,
        ownerQq: '359179515',
        ownerWechatId: '',
        isMaskTarget: (k) => maskOnQqOwner && (k === 'qq:private:359179515' || k === 'private:359179515'),
      }),
      redactSensitiveText: (t) => t,
      setStateDirHardened: () => {},
      getState: () => ({ sessions: {} }),
      setState: () => {},
    });

    // 全局角色未设置（方便群聊走默认哈基米），仅给主人 QQ 私聊单独绑定了「温柔姐姐」
    fsMgr.writeRoleState(null, 'active', {});
    fsMgr.setSessionRoleOverride('qq:private:359179515', '温柔姐姐');

    // 1) 默认开启 followOwnerPrivateRole 时：桌宠自动继承「温柔姐姐」，消除回退默认哈基米导致的精分
    assert.equal(fsMgr.resolveSessionRole('qq:group:88888'), null, '普通群聊继续保持无全局角色卡');
    assert.equal(fsMgr.resolveSessionRole('qq:private:359179515'), '温柔姐姐');
    assert.equal(fsMgr.resolveSessionRole(DESKTOP_PET_SESSION_KEY), '温柔姐姐', '桌宠应自动对齐主人私聊独立角色卡');

    const nowMs = Date.now();
    const socialV2 = {
      conversations: new Map([
        [DESKTOP_PET_SESSION_KEY, {
          recentMessages: [
            { sender: '主人', plain: '今晚降温了', isSelf: false, ts: nowMs - 5000 },
            { sender: '我', plain: '嗨大号猫猫，快多穿件外套喵！', isSelf: true, ts: nowMs - 4000 },
          ],
        }],
        ['qq:private:359179515', {
          recentMessages: [
            { sender: '主人', plain: '姐姐我刚下班', isSelf: false, ts: nowMs - 3000 },
            { sender: '我', plain: '弟弟辛苦啦，姐姐给你留了热汤。', isSelf: true, ts: nowMs - 2000 },
          ],
        }],
      ]),
    };

    // 两端同为「温柔姐姐」时：跨端对话正常互通
    const alignedBlock = buildWakeCrossSessionMemoryBlock({
      key: 'qq:private:359179515',
      cfg: { ownerQQ: '359179515', socialV2: { context: { privateReadGroupMemory: true } } },
      socialV2,
      allowed: () => true,
      canonicalV2Key: (k) => canonicalPlatformSessionKey(k),
      isOwnerQqSessionKey: (k) => k === 'qq:private:359179515',
      isOwnerPrivateSessionKey: (k) => k === 'qq:private:359179515' || k === DESKTOP_PET_SESSION_KEY,
      resolveLinkedPeer: () => null,
      isOwnerMemorySession: true,
      activeOwnerInterop: { syncEnabled: true, ownerQq: '359179515', ownerWechatId: '' },
      resolveSessionRole: fsMgr.resolveSessionRole,
      contextQuery: '今晚降温下班',
      shortHistory: null,
    });
    assert.match(alignedBlock, /今晚降温了/, '人设一致时跨端近期对话正常互通');

    // 2) 当用户关闭 followOwnerPrivateRole（或将 desktop:pet 单独固定为内置哈基米）使两边人设不同时：
    //    即使 syncMemoryWithChat 仍为 true，跨端台词与气泡镜像也必须自动物理隔离，绝不把桌宠的“大号猫猫/喵”标成姐姐自己说的“你：…”！
    petCfg = normalizeDesktopPetConfig({ syncMemoryWithChat: true, followOwnerPrivateRole: false });
    assert.equal(fsMgr.resolveSessionRole(DESKTOP_PET_SESSION_KEY), null, '关闭自动对齐后桌宠回到内置哈基米');

    const isolatedQqBlock = buildWakeCrossSessionMemoryBlock({
      key: 'qq:private:359179515',
      cfg: { ownerQQ: '359179515', socialV2: { context: { privateReadGroupMemory: true } } },
      socialV2,
      allowed: () => true,
      canonicalV2Key: (k) => canonicalPlatformSessionKey(k),
      isOwnerQqSessionKey: (k) => k === 'qq:private:359179515',
      isOwnerPrivateSessionKey: (k) => k === 'qq:private:359179515' || k === DESKTOP_PET_SESSION_KEY,
      resolveLinkedPeer: () => null,
      isOwnerMemorySession: true,
      activeOwnerInterop: { syncEnabled: true, ownerQq: '359179515', ownerWechatId: '' },
      resolveSessionRole: fsMgr.resolveSessionRole,
      contextQuery: '大号猫猫今晚降温',
      shortHistory: null,
    });
    assert.doesNotMatch(isolatedQqBlock, /大号猫猫|今晚降温了/, '两端人设不一致时严禁把桌宠哈基米台词注入 QQ 姐姐提示词');

    // 校验 /api/pet/interop/recall 在人设不一致时同样不会把 QQ 姐姐的台词塞进桌宠 <observation>
    const petRuntime = createDesktopPetRuntime({
      stateDir,
      getConfig: () => petCfg,
      saveConfig: (next) => { petCfg = next; },
      getOwnerIdentity: () => ({ syncEnabled: true, ownerQq: '359179515', ownerWechatId: '' }),
      getRoleName: () => fsMgr.resolveSessionRole(DESKTOP_PET_SESSION_KEY) || '哈基米',
      isChannelPersonaAligned: (sourceKey) => {
        const a = resolveOwnerChannelPersonaSignature(DESKTOP_PET_SESSION_KEY, { resolveSessionRole: fsMgr.resolveSessionRole });
        const b = resolveOwnerChannelPersonaSignature(sourceKey, { resolveSessionRole: fsMgr.resolveSessionRole });
        return a === b;
      },
    });
    petRuntime.notifyCrossChannelOwnerMessage({
      channel: 'qq',
      sourceKey: 'qq:private:359179515',
      direction: 'out',
      text: '弟弟辛苦啦，姐姐给你留了热汤。',
    });
    assert.equal(petRuntime.getStatus().lastBubble, null, '人设不一致时不得将 QQ 姐姐气泡镜像到哈基米桌宠头上');

    const petRoute = createDesktopPetRoutes({
      STATE_DIR: stateDir,
      cfg: { ownerQQ: '359179515', socialV2: { memoryV2: { enabled: false } } },
      socialV2,
      isOwnerPrivateSessionKey: (k) => k === 'qq:private:359179515' || k === DESKTOP_PET_SESSION_KEY,
      resolveSessionRole: fsMgr.resolveSessionRole,
      readRoleState: fsMgr.readRoleState,
      currentRoleHintV2: (k) => (fsMgr.resolveSessionRole(k) === '温柔姐姐' ? sisterCard : ''),
      desktopPetRuntime: petRuntime,
    });
    const recallMismatch = await invokeRoute(petRoute, {
      method: 'POST',
      urlPath: '/api/pet/interop/recall',
      body: { query: '热汤下班' },
    });
    assert.equal(recallMismatch.statusCode, 200);
    assert.equal(recallMismatch.body.persona, null);
    assert.doesNotMatch(recallMismatch.body.lines.join('\n'), /弟弟辛苦啦|姐姐我刚下班/, '人设不一致时桌宠不得拉取 QQ 姐姐近期台词');

    // 3) 支持显式给 desktop:pet 设置 __builtin_hakimi__ 独立覆盖并持久化落盘
    petCfg = normalizeDesktopPetConfig({ syncMemoryWithChat: true, followOwnerPrivateRole: true });
    const pinRes = fsMgr.setSessionRoleOverride(DESKTOP_PET_SESSION_KEY, '__builtin_hakimi__');
    assert.equal(pinRes.key, 'desktop:pet');
    assert.equal(pinRes.effectiveRole, null);
    assert.equal(fsMgr.resolveSessionRole(DESKTOP_PET_SESSION_KEY), null, '显式固定内置哈基米优先于自动继承');
    fsMgr.setSessionRoleOverride(DESKTOP_PET_SESSION_KEY, 'default');
    assert.equal(fsMgr.resolveSessionRole(DESKTOP_PET_SESSION_KEY), '温柔姐姐', '清除覆盖后恢复自动继承主人私聊角色卡');

    // 4) 当 QQ 私聊挂载了外部假面 (ownerContext mask) 时，桌宠不误继承假面背后的旧角色覆盖且严格隔离跨端对话
    maskOnQqOwner = true;
    assert.equal(fsMgr.resolveSessionRole(DESKTOP_PET_SESSION_KEY), null);
    const maskOwnerCtx = { isTargetKey: (k) => k === 'qq:private:359179515' };
    const maskDialog = buildOwnerRecentCrossChannelDialog({
      socialV2,
      currentKey: DESKTOP_PET_SESSION_KEY,
      ownerQq: '359179515',
      resolveChannelPersona: (ch) => resolveOwnerChannelPersonaSignature(ch, {
        resolveSessionRole: fsMgr.resolveSessionRole,
        ownerContext: maskOwnerCtx,
      }),
      nowMs,
    });
    assert.equal(maskDialog.lines.length, 0, '假面会话必须与桌宠严格隔离跨端台词');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});
