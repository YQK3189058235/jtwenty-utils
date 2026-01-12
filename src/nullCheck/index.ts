/**
 * 空值检测配置选项
 */
export interface NullCheckConfig {
    // 特殊值处理
    treatZeroAsEmpty?: boolean;
    treatFalseAsEmpty?: boolean;
    treatNaNAsEmpty?: boolean;
    treatEmptyStringAsEmpty?: boolean;

    // 对象检测选项
    checkEnumerableOnly?: boolean;
    checkSymbolKeys?: boolean;
    checkInheritedProps?: boolean;
    ignoreBuiltinObjects?: boolean;

    // 集合类型
    treatEmptyMapAsEmpty?: boolean;
    treatEmptySetAsEmpty?: boolean;

    // 自定义空值列表
    customEmptyValues?: any[];
}

/**
 * 检测目标类型
 */
export type NullCheckTarget =
    | 'isNull'            // 检测单个值是否为空
    | 'isNotNull'         // 检测单个值是否非空
    | 'isNullOne'         // 检测多个值中是否至少有一个为空
    | 'isNullAll'         // 检测多个值是否全部为空
    | 'isNotNullAll'      // 检测多个值是否全部非空
    | 'isNullOneByObject' // 检测对象属性是否存在空值
    | 'isNullAllByObject' // 检测对象所有属性是否都为空
    | 'filterNull'        // 过滤数组中的空值
    | 'findNull'          // 查找数组中的第一个空值
    | 'findNotNull';      // 查找数组中的第一个非空值

/**
 * 常用配置预设
 */
export const NullCheckPresets = {
    // 默认配置
    DEFAULT: {},

    // 严格配置
    STRICT: {
        treatZeroAsEmpty: true,
        treatFalseAsEmpty: true,
        treatNaNAsEmpty: true
    } as NullCheckConfig,

    // 宽松配置
    LOOSE: {
        treatEmptyStringAsEmpty: false,
        treatNaNAsEmpty: false,
        treatEmptyMapAsEmpty: false,
        treatEmptySetAsEmpty: false
    } as NullCheckConfig,

    // 表单配置
    FORM: {
        treatZeroAsEmpty: false,
        treatFalseAsEmpty: false,
        treatEmptyStringAsEmpty: true
    } as NullCheckConfig,

    // 深度配置
    DEEP: {
        checkEnumerableOnly: false,
        checkSymbolKeys: true,
        checkInheritedProps: true,
        ignoreBuiltinObjects: false
    } as NullCheckConfig,

    // 数据库配置
    DATABASE: {
        treatEmptyStringAsEmpty: true
    } as NullCheckConfig,

    // API配置
    API: {
        treatZeroAsEmpty: false,
        treatFalseAsEmpty: false,
        treatEmptyStringAsEmpty: true
    } as NullCheckConfig
} as const;

/**
 * 预设检测器类型
 */
type NullCheckerPresets = {
    default: (value: unknown) => boolean;
    strict: (value: unknown) => boolean;
    loose: (value: unknown) => boolean;
    form: (value: unknown) => boolean;
    deep: (value: unknown) => boolean;
};

/**
 * 创建基于配置的核心空值检测器
 */
const createEmptyChecker = (config: NullCheckConfig = {}): ((value: unknown) => boolean) => {
    const {
        treatZeroAsEmpty = false,
        treatFalseAsEmpty = false,
        treatNaNAsEmpty = true,
        treatEmptyStringAsEmpty = true,
        checkEnumerableOnly = true,
        checkSymbolKeys = false,
        checkInheritedProps = false,
        ignoreBuiltinObjects = true,
        treatEmptyMapAsEmpty = true,
        treatEmptySetAsEmpty = true,
        customEmptyValues = []
    } = config;

    // 内置对象类型检查（单次编译）
    const builtinConstructors = [Date, RegExp, Error, Promise, ArrayBuffer, Function];

    return function isEmpty(value: unknown): boolean {
        // 1. 检查自定义空值
        if (customEmptyValues.length > 0) {
            for (const emptyValue of customEmptyValues) {
                if (Object.is(emptyValue, value) || emptyValue === value) {
                    return true;
                }
            }
        }

        // 2. 基础空值检查
        if (value == null) return true;

        // 3. 类型特定检查
        switch (typeof value) {
            case 'string':
                return treatEmptyStringAsEmpty && value === '';

            case 'number':
                if (treatNaNAsEmpty && Number.isNaN(value)) return true;
                if (treatZeroAsEmpty && value === 0) return true;
                return false;

            case 'boolean':
                return treatFalseAsEmpty && !value;

            case 'object': {
                // 数组检查
                if (Array.isArray(value)) {
                    return value.length === 0;
                }

                // Map/Set检查
                if (treatEmptyMapAsEmpty && value instanceof Map) {
                    return value.size === 0;
                }
                if (treatEmptySetAsEmpty && value instanceof Set) {
                    return value.size === 0;
                }

                // 对象检查
                if (ignoreBuiltinObjects) {
                    for (const Ctor of builtinConstructors) {
                        if (value instanceof Ctor) return false;
                    }
                }

                // 收集属性键
                let keys: (string | symbol)[] = [];
                if (checkEnumerableOnly) {
                    keys = Object.keys(value);
                    if (checkSymbolKeys) {
                        const symbols = Object.getOwnPropertySymbols(value);
                        if (symbols.length > 0) {
                            keys = keys.concat(symbols);
                        }
                    }
                } else {
                    keys = Reflect.ownKeys(value);
                }

                // 检查继承属性
                if (checkInheritedProps) {
                    for (const key in value) {
                        return false;
                    }
                    return keys.length === 0;
                }

                return keys.length === 0;
            }

            default:
                // Symbol, BigInt, function 等视为非空
                return false;
        }
    };
};

/**
 * 性能优化：缓存配置检测器
 */
const checkerCache = new WeakMap<NullCheckConfig, ReturnType<typeof createEmptyChecker>>();

const getCachedEmptyChecker = (config: NullCheckConfig = {}): ReturnType<typeof createEmptyChecker> => {
    // 创建一个新的对象作为缓存键，避免修改原配置
    const cacheKey = { ...config };

    if (!checkerCache.has(cacheKey)) {
        checkerCache.set(cacheKey, createEmptyChecker(config));
    }
    return checkerCache.get(cacheKey)!;
};

/**
 * 统一空值检测主函数
 */
function checkNull<T>(
    target: 'isNull' | 'isNotNull',
    objOrValue: T,
    config?: NullCheckConfig
): boolean;

function checkNull<T>(
    target: 'isNullOne' | 'isNullAll' | 'isNotNullAll',
    objOrValue: T[],
    config?: NullCheckConfig
): boolean;

function checkNull<T>(
    target: 'filterNull' | 'findNull' | 'findNotNull',
    objOrValue: T[],
    config?: NullCheckConfig
): T[] | T | undefined;

function checkNull<T extends Record<string, unknown>>(
    target: 'isNullOneByObject' | 'isNullAllByObject',
    objOrValue: T,
    config?: NullCheckConfig
): string | boolean | undefined;

function checkNull(
    target: NullCheckTarget,
    objOrValue: any,
    config: NullCheckConfig = {}
): any {
    const isEmpty = getCachedEmptyChecker(config);

    switch (target) {
        case 'isNull':
            return isEmpty(objOrValue);

        case 'isNotNull':
            return !isEmpty(objOrValue);

        case 'isNullOne': {
            if (!Array.isArray(objOrValue)) return false;
            for (const item of objOrValue) {
                if (isEmpty(item)) return true;
            }
            return false;
        }

        case 'isNullAll': {
            if (!Array.isArray(objOrValue)) return false;
            for (const item of objOrValue) {
                if (!isEmpty(item)) return false;
            }
            return true;
        }

        case 'isNotNullAll': {
            if (!Array.isArray(objOrValue)) return false;
            for (const item of objOrValue) {
                if (isEmpty(item)) return false;
            }
            return true;
        }

        case 'isNullOneByObject': {
            if (objOrValue && typeof objOrValue === 'object') {
                for (const [key, value] of Object.entries(objOrValue)) {
                    if (isEmpty(value)) return key;
                }
            }
            return undefined;
        }

        case 'isNullAllByObject': {
            if (objOrValue && typeof objOrValue === 'object') {
                for (const value of Object.values(objOrValue)) {
                    if (!isEmpty(value)) return false;
                }
                return true;
            }
            return true;
        }

        case 'filterNull': {
            if (!Array.isArray(objOrValue)) return [];
            const result: any[] = [];
            for (const item of objOrValue) {
                if (!isEmpty(item)) result.push(item);
            }
            return result;
        }

        case 'findNull':
            if (!Array.isArray(objOrValue)) return undefined;
            for (const item of objOrValue) {
                if (isEmpty(item)) return item;
            }
            return undefined;

        case 'findNotNull':
            if (!Array.isArray(objOrValue)) return undefined;
            for (const item of objOrValue) {
                if (!isEmpty(item)) return item;
            }
            return undefined;

        default:
            throw new Error(`Unknown target: ${target}`);
    }
}

/**
 * 预设检测器
 */
export const nullChecker: NullCheckerPresets = {
    default: (value: unknown) => checkNull('isNull', value),
    strict: (value: unknown) => checkNull('isNull', value, NullCheckPresets.STRICT),
    loose: (value: unknown) => checkNull('isNull', value, NullCheckPresets.LOOSE),
    form: (value: unknown) => checkNull('isNull', value, NullCheckPresets.FORM),
    deep: (value: unknown) => checkNull('isNull', value, NullCheckPresets.DEEP)
};

/**
 * 快捷方法（保持原有API兼容）
 */

// 单个值检测
export const isNull = (value: unknown, config?: NullCheckConfig): boolean =>
    checkNull('isNull', value, config);

export const isNotNull = <T>(value: T, config?: NullCheckConfig): value is NonNullable<T> =>
    checkNull('isNotNull', value, config) as value is NonNullable<T>;

// 数组检测
export const isNullOne = (...values: unknown[]) => checkNull('isNullOne', values);
export const isNullAll = (...values: unknown[]) => checkNull('isNullAll', values);
export const isNotNullAll = (...values: unknown[]) => checkNull('isNotNullAll', values);

// 对象检测
export const isNullOneByObject = (obj: Record<string, unknown>, config?: NullCheckConfig): string | undefined =>
    checkNull('isNullOneByObject', obj, config);

export const isNullAllByObject = (obj: Record<string, unknown>, config?: NullCheckConfig): boolean =>
    checkNull('isNullAllByObject', obj, config);

// 数组操作
export const filterNull = <T>(arr: T[], config?: NullCheckConfig): T[] =>
    checkNull('filterNull', arr, config) as T[];

export const findNull = <T>(arr: T[], config?: NullCheckConfig): T | undefined =>
    checkNull('findNull', arr, config) as T | undefined;

export const findNotNull = <T>(arr: T[], config?: NullCheckConfig): T | undefined =>
    checkNull('findNotNull', arr, config) as T | undefined;

/**
 * 创建自定义检测器
 */
export function createNullChecker(config: NullCheckConfig) {
    const isEmpty = getCachedEmptyChecker(config);

    return {
        isEmpty: (value: unknown) => isEmpty(value),
        isNotEmpty: (value: unknown) => !isEmpty(value),
        filter: <T>(arr: T[]) => {
            const result: T[] = [];
            for (const item of arr) {
                if (!isEmpty(item)) result.push(item);
            }
            return result;
        },
        findEmpty: <T>(arr: T[]): T | undefined => {
            for (const item of arr) {
                if (isEmpty(item)) return item;
            }
            return undefined;
        },
        findNotEmpty: <T>(arr: T[]): T | undefined => {
            for (const item of arr) {
                if (!isEmpty(item)) return item;
            }
            return undefined;
        }
    };
}

/**
 * 批量检测工具类
 */
export class BatchNullChecker {
    private isEmpty: ReturnType<typeof createEmptyChecker>;

    constructor(config: NullCheckConfig = {}) {
        this.isEmpty = getCachedEmptyChecker(config);
    }

    checkOne(value: unknown): boolean {
        return this.isEmpty(value);
    }

    checkAll(values: unknown[]): boolean {
        for (const value of values) {
            if (!this.isEmpty(value)) return false;
        }
        return true;
    }

    checkAny(values: unknown[]): boolean {
        for (const value of values) {
            if (this.isEmpty(value)) return true;
        }
        return false;
    }

    filter<T>(values: T[]): T[] {
        const result: T[] = [];
        for (const value of values) {
            if (!this.isEmpty(value)) result.push(value);
        }
        return result;
    }

    map<T, R>(values: T[], mapper: (value: T) => R): (R | null)[] {
        return values.map(value =>
            this.isEmpty(value) ? null : mapper(value)
        );
    }

    reduce<T, R>(
        values: T[],
        reducer: (acc: R, value: T) => R,
        initialValue: R
    ): R {
        let result = initialValue;
        for (const value of values) {
            if (!this.isEmpty(value)) {
                result = reducer(result, value);
            }
        }
        return result;
    }
}

/**
 * 链式调用工具
 */
export function nullCheckChain(value: unknown) {
    return {
        value,

        with(config: NullCheckConfig) {
            const isEmpty = getCachedEmptyChecker(config);
            return {
                value: this.value,
                isEmpty: () => isEmpty(this.value),
                isNotEmpty: () => !isEmpty(this.value)
            };
        },

        isEmpty(config?: NullCheckConfig) {
            return checkNull('isNull', this.value, config);
        },

        isNotEmpty(config?: NullCheckConfig) {
            return checkNull('isNotNull', this.value, config);
        },

        ifEmpty<T>(callback: () => T, config?: NullCheckConfig): T | undefined {
            if (checkNull('isNull', this.value, config)) {
                return callback();
            }
            return undefined;
        },

        ifNotEmpty<T>(callback: (value: NonNullable<typeof this.value>) => T, config?: NullCheckConfig): T | undefined {
            if (checkNull('isNotNull', this.value, config)) {
                return callback(this.value as NonNullable<typeof this.value>);
            }
            return undefined;
        }
    };
}

/**
 * 空值转换工具
 */
export function toDefaultIfNull<T>(
    value: T,
    defaultValue: T,
    config?: NullCheckConfig
): T {
    return isNull(value, config) ? defaultValue : value;
}

export function toNullIfEmpty<T>(
    value: T,
    config?: NullCheckConfig
): T | null {
    return isNull(value, config) ? null : value;
}

export function coalesce<T>(...values: T[]): T | undefined {
    return findNotNull(values);
}

/**
 * 对象清理工具
 */
export function cleanObject<T extends Record<string, any>>(
    obj: T,
    config?: NullCheckConfig
): Partial<T> {
    const result: Partial<T> = {};

    for (const [key, value] of Object.entries(obj)) {
        if (!isNull(value, config)) {
            result[key as keyof T] = value;
        }
    }

    return result;
}

export function cleanObjectDeep<T extends Record<string, any>>(
    obj: T,
    config?: NullCheckConfig
): Partial<T> {
    const result: Partial<T> = {};

    for (const [key, value] of Object.entries(obj)) {
        if (isNull(value, config)) {
            continue;
        }

        // 递归处理嵌套对象
        if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
            const cleaned = cleanObjectDeep(value, config);
            if (!isNull(cleaned, config)) {
                result[key as keyof T] = cleaned as T[keyof T];
            }
        } else {
            result[key as keyof T] = value;
        }
    }

    return result;
}

/**
 * 验证工具类
 */
export class NullValidator {
    private errors: string[] = [];

    constructor(
        private fieldName: string,
        private value: unknown,
        private config?: NullCheckConfig
    ) { }

    required(message = `${this.fieldName} is required`): this {
        if (isNull(this.value, this.config)) {
            this.errors.push(message);
        }
        return this;
    }

    optional(): this {
        return this;
    }

    validate(): string[] {
        return this.errors;
    }

    isValid(): boolean {
        return this.errors.length === 0;
    }

    throwIfInvalid(): void {
        if (!this.isValid()) {
            throw new Error(`Validation failed: ${this.errors.join(', ')}`);
        }
    }
}

/**
 * TypeScript 类型守卫工具
 */
export function assertNotNull<T>(
    value: T,
    message?: string,
    config?: NullCheckConfig
): asserts value is NonNullable<T> {
    if (isNull(value, config)) {
        throw new Error(message || 'Value is null or empty');
    }
}

export function ensureNotNull<T>(
    value: T,
    defaultValue: NonNullable<T>,
    config?: NullCheckConfig
): NonNullable<T> {
    return isNull(value, config) ? defaultValue : (value as NonNullable<T>);
}

/**
 * 主导出对象
 */
export const nullCheck = {
    // 核心函数
    checkNull,
    createNullChecker,
    getCachedEmptyChecker,

    // 快捷方法
    isNull,
    isNotNull,
    isNullOne,
    isNullAll,
    isNotNullAll,
    isNullOneByObject,
    isNullAllByObject,
    filterNull,
    findNull,
    findNotNull,

    // 预设
    presets: NullCheckPresets,
    checker: nullChecker,

    // 工具类
    BatchNullChecker,
    NullValidator,

    // 工具函数
    nullCheckChain,
    toDefaultIfNull,
    toNullIfEmpty,
    coalesce,
    cleanObject,
    cleanObjectDeep,
    assertNotNull,
    ensureNotNull,

    // 链式API
    chain: nullCheckChain
};

// 默认导出
export default nullCheck;