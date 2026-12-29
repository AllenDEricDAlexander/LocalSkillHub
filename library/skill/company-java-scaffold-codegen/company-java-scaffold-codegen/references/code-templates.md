# Company Java Scaffold Code Templates

Use these as shape templates. Replace placeholders with repository-specific names and imports.

Placeholders:

- `${Module}`: module name, such as `corp`.
- `${Root}`: root package, such as `com.amugua.corp`.
- `${Entity}`: class prefix, such as `CorpStorage`.
- `${entity}`: lower camel class prefix, such as `corpStorage`.
- `${desc}`: Chinese table/business description.
- `${table}`: database table name.
- `${bizPath}`: path such as `/corp/storage`.
- `${Pk}`: primary key property with initial uppercase, such as `StorageId`.
- `${pk}`: primary key property, such as `storageId`.
- `${pkType}`: primary key type, such as `Long`.
- `${pkColumn}`: primary key DB column, such as `storage_id`.

## Biz

```java
package ${Root}.biz;

import javax.servlet.http.HttpServletRequest;
import javax.servlet.http.HttpServletResponse;

import org.apache.http.HttpStatus;
import org.slf4j.Logger;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Controller;
import org.springframework.web.bind.annotation.ModelAttribute;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestMethod;
import org.springframework.web.bind.annotation.ResponseBody;

import com.amugua.common.annotation.ApiDeploy;
import com.amugua.common.annotation.ApiReturn;
import com.amugua.common.auth.Auths;
import com.amugua.common.constant.ExceptionConstant;
import com.amugua.common.constant.WebMessageConstant;
import com.amugua.common.enums.BizType;
import com.amugua.common.exception.BusinessException;
import com.amugua.common.result.Result;
import com.amugua.log.factory.LoggerFactory;
import com.amugua.log.utils.LogUtil;

import ${Root}.entity.atom.${Entity}Atom;
import ${Root}.entity.dto.${Entity}Dto;
import ${Root}.entity.query.${Entity}Query;
import ${Root}.service.${Entity}Service;

@Controller
@RequestMapping("${bizPath}")
@ApiDeploy(bizType = BizType.BACK, annoDoc = true, desc = "${desc}业务", version = "1.0.0", sorts = {})
public class ${Entity}Biz {
    private static final Logger LOGGER = LoggerFactory.getLogger(${Entity}Biz.class);

    @Autowired
    private ${Entity}Service ${entity}Service;

    @RequestMapping(value = "/get_dto_page")
    @ResponseBody
    @ApiReturn(value = "分页获取表单", bizType = { BizType.BACK },
        resultFormat = true, type = ${Entity}Dto.class, pagePojo = true)
    public Result getDtoPage(HttpServletRequest request, HttpServletResponse response,
                             @ModelAttribute ${Entity}Query query) {
        try {
            Long entId = Auths.getEntId(request);
            if (entId == null) {
                throw BusinessException.getWarn(ExceptionConstant.INVALD_PARA, "entId|商户编号");
            }
            query.setEntId(entId);
            query.setPageEnabled(true);
            return Result.getDataResult(${entity}Service.getDtoPage(query));
        } catch (BusinessException e) {
            return Result.getFailResult(e);
        } catch (Exception e) {
            LogUtil.error(LOGGER, e, e.getMessage());
            return Result.getFailResult(WebMessageConstant.OP_FAILURE, "请稍后重试或联系管理员");
        }
    }

    @RequestMapping(value = "/add", method = RequestMethod.POST)
    @ResponseBody
    @ApiReturn(value = "添加一条记录", bizType = { BizType.BACK },
        resultFormat = true, type = String.class)
    public Result addAtom(HttpServletRequest request, HttpServletResponse response,
                          @ModelAttribute ${Entity}Atom atom) {
        try {
            Long entId = Auths.getEntId(request);
            if (entId == null) {
                throw BusinessException.getWarn(ExceptionConstant.INVALD_PARA, "entId|商户编号");
            }
            atom.setEntId(entId);
            return Result.getDataResult(${entity}Service.addAtom(atom));
        } catch (BusinessException e) {
            response.setStatus(HttpStatus.SC_ACCEPTED);
            return Result.getFailResult(e);
        } catch (Exception e) {
            response.setStatus(HttpStatus.SC_ACCEPTED);
            LogUtil.error(LOGGER, e, e.getMessage());
            return Result.getFailResult(WebMessageConstant.OP_FAILURE, "请稍后重试或联系管理员");
        }
    }
}
```

## Service

```java
package ${Root}.service;

import java.util.List;

import com.amugua.common.annotation.NttpModule;
import com.amugua.common.exception.BusinessException;
import com.amugua.common.page.PaginationResult;

import ${Root}.entity.atom.${Entity}Atom;
import ${Root}.entity.dto.${Entity}Dto;
import ${Root}.entity.dto.${Entity}ImportDto;
import ${Root}.entity.query.${Entity}Query;

@NttpModule("${Module}")
public interface ${Entity}Service {
    ${Entity}Atom getAtomById(Long entId, ${pkType} ${pk}) throws BusinessException;

    ${Entity}Dto getCtrlDtoById(Long entId, ${pkType} ${pk}, ${Entity}Query query)
        throws BusinessException;

    ${Entity}Dto getDtoById(Long entId, ${pkType} ${pk}) throws BusinessException;

    int getCount(${Entity}Query query) throws BusinessException;

    List<${Entity}Atom> getAtomList(${Entity}Query query) throws BusinessException;

    List<${Entity}Dto> getDtoList(${Entity}Query query) throws BusinessException;

    PaginationResult<${Entity}Atom> getAtomPage(${Entity}Query query) throws BusinessException;

    PaginationResult<${Entity}Dto> getDtoPage(${Entity}Query query) throws BusinessException;

    ${Entity}Atom addAtom(${Entity}Atom atom) throws BusinessException;

    ${Entity}Dto addDto(${Entity}Dto dto, Boolean verify, Boolean cascade) throws BusinessException;

    ${Entity}Atom modifyAtom(${Entity}Atom atom) throws BusinessException;

    ${Entity}Dto modifyDto(${Entity}Dto dto, Boolean verify, Boolean cascade) throws BusinessException;

    void modifyAtomByQuery(${Entity}Atom atom, ${Entity}Query query) throws BusinessException;

    void removeById(Long entId, ${pkType} ${pk}) throws BusinessException;

    void removeByIdLogic(Long entId, ${pkType} ${pk}) throws BusinessException;

    List<${Entity}ImportDto> checkImportDatas(Long entId, List<${Entity}ImportDto> importList)
        throws BusinessException;
}
```

## ServiceImpl

```java
package ${Root}.service.impl;

import java.util.List;
import java.util.Objects;

import org.apache.commons.collections.CollectionUtils;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;

import com.amugua.common.constant.ExceptionConstant;
import com.amugua.common.exception.BusinessException;
import com.amugua.common.page.PaginationResult;
import com.google.common.collect.Lists;

import ${Root}.dao.${Entity}Dao;
import ${Root}.entity.atom.${Entity}Atom;
import ${Root}.entity.dto.${Entity}Dto;
import ${Root}.entity.query.${Entity}Query;
import ${Root}.service.${Entity}Service;
import ${Root}.service.cascade.${Entity}Cascade;
import ${Root}.service.convert.${Entity}Convert;
import ${Root}.service.verify.${Entity}Verify;

@Service("${entity}Service")
public class ${Entity}ServiceImpl implements ${Entity}Service {
    @Autowired
    private ${Entity}Dao ${entity}Dao;
    @Autowired
    private ${Entity}Verify ${entity}Verify;
    @Autowired
    private ${Entity}Convert ${entity}Convert;
    @Autowired
    private ${Entity}Cascade ${entity}Cascade;

    @Override
    public ${Entity}Atom getAtomById(Long entId, ${pkType} ${pk}) throws BusinessException {
        if (entId == null) {
            throw BusinessException.getWarn(ExceptionConstant.INVALD_PARA, "entId|商户编号");
        }
        if (${pk} == null) {
            throw BusinessException.getWarn(ExceptionConstant.INVALD_PARA, "${pk}|${desc}编号");
        }
        ${Entity}Query query = new ${Entity}Query();
        query.setEntId(entId);
        query.set${Pk}(${pk});
        return ${entity}Dao.findById(query);
    }

    @Override
    public List<${Entity}Atom> getAtomList(${Entity}Query query) throws BusinessException {
        if (query.getEntId() == null) {
            throw BusinessException.getWarn(ExceptionConstant.INVALD_PARA, "entId|商户编号");
        }
        return ${entity}Dao.findList(query);
    }

    @Override
    public PaginationResult<${Entity}Atom> getAtomPage(${Entity}Query query) throws BusinessException {
        PaginationResult<${Entity}Atom> paginationResult = new PaginationResult<${Entity}Atom>();
        paginationResult.setResults(this.getAtomList(query));
        paginationResult.setPagination(query);
        return paginationResult;
    }

    @Override
    public ${Entity}Atom addAtom(${Entity}Atom atom) throws BusinessException {
        if (atom.getEntId() == null) {
            throw BusinessException.getWarn(ExceptionConstant.INVALD_PARA, "entId|商户编号");
        }
        atom = ${entity}Verify.checkAddData(atom);
        atom = ${entity}Convert.convertToAtom(atom.getEntId(), atom);
        ${entity}Dao.insert(atom);
        ${entity}Cascade.addCascade(atom);
        return atom;
    }

    @Override
    public void removeByIdLogic(Long entId, ${pkType} ${pk}) throws BusinessException {
        ${Entity}Atom atom = this.getAtomById(entId, ${pk});
        if (atom == null) {
            return;
        }
        ${entity}Verify.checkLogicRemoveData(atom);
        atom.setDeleted(true);
        ${entity}Dao.update(atom);
        ${entity}Cascade.logicRemoveCascade(atom);
    }
}
```

## Dao

```java
package ${Root}.dao;

import java.util.List;

import org.springframework.stereotype.Repository;

import com.amugua.ddl.annotation.RuleTable;
import com.amugua.ddl.vo.BatchInsertTask;
import com.amugua.ddl.vo.BatchUpdateTask;

import ${Root}.entity.atom.${Entity}Atom;
import ${Root}.entity.query.${Entity}Query;

@Repository
@RuleTable("${table}")
public interface ${Entity}Dao {
    int insert(${Entity}Atom entity);

    int batchReplace(BatchInsertTask batchInsertTask);

    int update(${Entity}Atom entity);

    int batchUpdate(BatchUpdateTask<${Entity}Atom, ${Entity}Query> batchUpdateTask);

    int delete(${Entity}Query query);

    List<${Entity}Atom> findList(${Entity}Query query);

    ${Entity}Atom findById(${Entity}Query query);

    ${Entity}Atom findByUnique(${Entity}Query query);

    int findCount(${Entity}Query query);
}
```

## Atom

```java
package ${Root}.entity.atom;

import java.io.Serializable;

import org.apache.ibatis.annotation.Result;
import org.apache.ibatis.type.JdbcType;

import com.amugua.common.annotation.ApiModel;
import com.amugua.common.annotation.ApiModelProperty;
import com.amugua.ddl.annotation.ResultMapResolver;

@ApiModel(description = "${desc}")
@ResultMapResolver(tableName = "${table}", mapId = "${Entity}AtomMap")
public class ${Entity}Atom implements Serializable {
    @ApiModelProperty(ignore = true)
    private static final long serialVersionUID = 1L;

    @ApiModelProperty(notes = "商户编号")
    private Long entId;

    @ApiModelProperty(notes = "${desc}编号")
    private ${pkType} ${pk};

    @ApiModelProperty(notes = "逻辑删除 0未删 1已删")
    private Boolean deleted;

    @Result(column = "ent_id", jdbcType = JdbcType.BIGINT)
    public Long getEntId() {
        return this.entId;
    }

    public void setEntId(Long entId) {
        this.entId = entId;
    }

    @Result(column = "${pkColumn}", jdbcType = JdbcType.BIGINT)
    public ${pkType} get${Pk}() {
        return this.${pk};
    }

    public void set${Pk}(${pkType} ${pk}) {
        this.${pk} = ${pk};
    }
}
```

## Query

```java
package ${Root}.entity.query;

import java.util.List;

import com.amugua.common.annotation.ApiModel;
import com.amugua.common.annotation.ApiModelProperty;
import com.amugua.common.page.Pagination;

@ApiModel(description = "${desc}查询对象")
public class ${Entity}Query extends Pagination {
    @ApiModelProperty(ignore = true)
    private static final long serialVersionUID = 1L;

    @ApiModelProperty(notes = "商户编号")
    private Long entId;

    @ApiModelProperty(notes = "${desc}编号")
    private ${pkType} ${pk};

    @ApiModelProperty(notes = "${desc}编号-IN字段，form表单可以用逗号分开的格式传入")
    private List<${pkType}> ${pk}s;

    @ApiModelProperty(notes = "名称-Like字段")
    private String nameLike;

    public ${Entity}Query() {
        this.setPkey("${pkColumn}");
    }
}
```

## DTO

```java
package ${Root}.entity.dto;

import java.io.Serializable;

import com.amugua.common.annotation.ApiModel;
import com.amugua.common.annotation.ApiModelProperty;

import ${Root}.entity.atom.${Entity}Atom;

@ApiModel(description = "${desc}")
public class ${Entity}Dto implements Serializable {
    @ApiModelProperty(ignore = true)
    private static final long serialVersionUID = 1L;

    @ApiModelProperty(notes = "原子对象")
    private ${Entity}Atom atom;

    @ApiModelProperty(notes = "状态")
    private String statusDesc;

    public ${Entity}Atom getAtom() {
        return this.atom;
    }

    public void setAtom(${Entity}Atom atom) {
        this.atom = atom;
    }
}
```

## ImportDto

```java
package ${Root}.entity.dto;

import java.io.Serializable;

import com.amugua.common.annotation.ApiModel;
import com.amugua.common.annotation.ApiModelProperty;
import com.amugua.common.excel.ExcelImport;

@ApiModel(description = "${desc}", parent = ExcelImport.class)
public class ${Entity}ImportDto extends ExcelImport implements Serializable {
    @ApiModelProperty(ignore = true)
    private static final long serialVersionUID = 1L;

    @ApiModelProperty(notes = "商户编号")
    private Long entId;

    @ApiModelProperty(notes = "${desc}编号")
    private ${pkType} ${pk};
}
```

## Convert

```java
package ${Root}.service.convert;

import java.util.Date;
import java.util.List;

import org.apache.commons.collections.CollectionUtils;
import org.springframework.stereotype.Component;

import com.amugua.common.exception.BusinessException;
import com.amugua.idwork.IdWorkerUtil;
import com.google.common.collect.Lists;

import ${Root}.entity.atom.${Entity}Atom;
import ${Root}.entity.dto.${Entity}Dto;
import ${Root}.entity.query.${Entity}Query;

@Component
public class ${Entity}Convert {
    public ${Entity}Dto convertToDto(Long entId, ${Entity}Atom atom, ${Entity}Query query)
        throws BusinessException {
        List<${Entity}Dto> results = this.convertToDtos(entId, Lists.newArrayList(atom), query);
        return CollectionUtils.isNotEmpty(results) ? results.get(0) : null;
    }

    public List<${Entity}Dto> convertToDtos(Long entId, List<${Entity}Atom> atoms,
                                            ${Entity}Query query) throws BusinessException {
        if (CollectionUtils.isEmpty(atoms)) {
            return Lists.newArrayList();
        }
        List<${Entity}Dto> dtos = Lists.newArrayList();
        for (${Entity}Atom atom : atoms) {
            ${Entity}Dto dto = new ${Entity}Dto();
            dto.setAtom(atom);
            dto = convertEnums(atom, dto);
            dto = convertSpecials(atom, dto);
            dtos.add(dto);
        }
        return dtos;
    }

    public ${Entity}Atom convertToAtom(Long entId, ${Entity}Atom atom) throws BusinessException {
        List<${Entity}Atom> results = this.convertToAtoms(entId, Lists.newArrayList(atom));
        return CollectionUtils.isNotEmpty(results) ? results.get(0) : null;
    }

    public List<${Entity}Atom> convertToAtoms(Long entId, List<${Entity}Atom> atoms)
        throws BusinessException {
        if (CollectionUtils.isEmpty(atoms)) {
            return Lists.newArrayList();
        }
        for (${Entity}Atom atom : atoms) {
            if (atom.get${Pk}() == null) {
                Long[] ids = IdWorkerUtil.getDateId();
                atom.set${Pk}(ids[0]);
                // Set createDate here if the Atom has that field.
            }
            dealDefault(atom);
        }
        return atoms;
    }

    public ${Entity}Atom dealDefault(${Entity}Atom atom) {
        if (atom.getDeleted() == null) {
            atom.setDeleted(false);
        }
        return atom;
    }
}
```

## Verify

```java
package ${Root}.service.verify;

import java.util.Objects;

import org.apache.commons.lang.StringUtils;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Component;

import com.amugua.common.constant.ExceptionConstant;
import com.amugua.common.exception.BusinessException;

import ${Root}.entity.atom.${Entity}Atom;
import ${Root}.entity.dto.${Entity}Dto;
import ${Root}.service.${Entity}Service;

@Component
public class ${Entity}Verify {
    @Autowired
    private ${Entity}Service ${entity}Service;

    public ${Entity}Atom checkBase(${Entity}Atom atom) throws BusinessException {
        if (atom == null) {
            throw BusinessException.getWarn(ExceptionConstant.ENTITY_NULL, "${desc}对象不能空");
        }
        return atom;
    }

    public ${Entity}Atom checkAddData(${Entity}Atom atom) throws BusinessException {
        atom = this.checkBase(atom);
        // Add unique-key checks here.
        return atom;
    }

    public ${Entity}Atom checkModifyData(${Entity}Atom oldAtom, ${Entity}Atom atom)
        throws BusinessException {
        atom = this.checkBase(atom);
        // Add unique-key checks here. Ignore the current record by primary key.
        return atom;
    }

    public ${Entity}Dto checkAddDtoData(${Entity}Dto dto) throws BusinessException {
        this.checkAddData(dto.getAtom());
        return dto;
    }
}
```

## Cascade

```java
package ${Root}.service.cascade;

import java.util.List;

import org.springframework.stereotype.Component;

import com.amugua.common.exception.BusinessException;

import ${Root}.entity.atom.${Entity}Atom;
import ${Root}.entity.dto.${Entity}Dto;
import ${Root}.entity.query.${Entity}Query;

@Component
public class ${Entity}Cascade {
    public void addCascade(${Entity}Atom atom) throws BusinessException {
    }

    public void addDtoCascade(${Entity}Dto dto) throws BusinessException {
    }

    public void modifyCascade(${Entity}Atom oldAtom, ${Entity}Atom atom) throws BusinessException {
    }

    public void modifyDtoCascade(${Entity}Atom oldAtom, ${Entity}Dto dto) throws BusinessException {
    }

    public void batchModifyCascade(${Entity}Atom atom, ${Entity}Query query) {
    }

    public void batchCascade(List<${Entity}Atom> atoms) throws BusinessException {
    }

    public void removeCascade(${Entity}Atom atom) throws BusinessException {
    }

    public void batchRemoveCascade(${Entity}Query query) throws BusinessException {
    }

    public void logicRemoveCascade(${Entity}Atom atom) throws BusinessException {
    }

    public void batchLogicRemoveCascade(${Entity}Query query) throws BusinessException {
    }
}
```

## Mapper XML

```xml
<?xml version="1.0" encoding="UTF-8" ?>
<!DOCTYPE mapper PUBLIC "-//mybatis.org//DTD Mapper 3.0//EN" "https://file.dianplus.cn/dtd/mybatis-3-mapper.dtd">
<mapper namespace="${Root}.dao.${Entity}Dao">
    <insert id="insert">
        insert into ${table_sname}
        <foreach collection="snames4insert" item="sname" open="(" separator="," close=")">
            ${sname}
        </foreach>
        values
        <foreach collection="snames4insert" item="sname" open="(" separator="," close=")">
            #{${s_l_name_insert_map[sname]}}
        </foreach>
    </insert>

    <sql id="whereQuery">
        <where>
            <if test="entId != null">
                and t.ent_id = #{entId}
            </if>
            <if test="${pk} != null">
                and t.${pkColumn} = #{${pk}}
            </if>
            <if test="nameLike != null and nameLike != ''">
                and name like concat('%', #{nameLike}, '%')
            </if>
        </where>
    </sql>

    <select id="findCount" resultType="java.lang.Integer">
        select count(1)
        from ${table_sname} t
        <include refid="whereQuery" />
    </select>

    <select id="findList" resultType="${Root}.entity.atom.${Entity}Atom">
        select
        <foreach collection="snames" item="item" separator=",">
            <![CDATA[t.${item} as `${s_l_name_map[item]}`]]>
        </foreach>
        from ${table_sname} t
        <include refid="whereQuery" />
        <if test="orderBy != null">
            order by ${orderBy}
        </if>
    </select>

    <select id="findById" resultType="${Root}.entity.atom.${Entity}Atom">
        select
        <foreach collection="snames" item="item" separator=",">
            <![CDATA[t.${item} as `${s_l_name_map[item]}`]]>
        </foreach>
        from ${table_sname} t
        <where>
            1=1
            and t.ent_id = #{entId}
            and t.${pkColumn} = #{${pk}}
        </where>
    </select>
</mapper>
```

